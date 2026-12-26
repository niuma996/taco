//! Shared sidecar daemon lifecycle: spawn, attach, shutdown, reap, and prewarm.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Mutex};

use crate::boot_trace;
#[cfg(unix)]
use crate::daemon_ipc::wait_for_control_socket_gone;
use crate::daemon_ipc::{
    connect_daemon_socket, control_socket_present, send_control_shutdown, wait_for_daemon_socket,
};
use crate::desktop_commands::{default_workspace_dir, read_desktop_config};
use crate::log_file::{self, LogFiles};
use crate::paths::{
    control_socket_path, find_repo_root, resolve_taco_home, resolve_taco_runtime_dir,
    strip_win_verbatim,
};
#[cfg(debug_assertions)]
use crate::sidecar_launcher::DEBUG_ONLY_PASSTHROUGH_ENV;
use crate::sidecar_launcher::{resolve_install_launcher, resolve_sidecar, PASSTHROUGH_ENV};

/// Claims the final quit or restart so a competing request cannot bypass
/// sidecar teardown. Programmatic exit events are not intercepted.
pub(crate) static EXIT_GATE: AtomicBool = AtomicBool::new(false);

pub struct AppState {
    /// The single shared sidecar process. Lock is held only across install / dispose;
    /// spawn runs outside the lock so dispose can acquire it, set the shutdown flag, and
    /// have the ensure pre-check see the flag before install — killing the orphan instead
    /// of leaving a zombie after a dispose race-kill.
    pub sidecar: Mutex<Option<SharedSidecar>>,
    next_process_generation: AtomicU64,
    /// True during disposal and until process exit on final shutdown. Ensure
    /// checks this before and after spawning to avoid publishing an orphan.
    shutdown_initiated: AtomicBool,
    /// A desktop restart must not race a regular sidecar disposal.
    shutdown_lock: Mutex<()>,
    /// Per-process log file family, set when a sidecar is installed. None
    /// before the first install; recreated on each new sidecar process so the
    /// file's lifetime matches the process lifetime. The reader task gets a
    /// clone of the inner `Arc` at install time (see `workspace_ensure`), so
    /// it can outlive the slot install without holding the Tauri State — and
    /// so a parallel aborting ensure never shares a handle with the winning
    /// one. The double-Arc is load-bearing: outer is the install-publish
    /// point (one writer at a time, behind a sync mutex since Tauri `State<T>`
    /// only `Deref`s to `T`); inner is the handle each reader owns.
    pub log_files: Arc<StdMutex<Option<Arc<StdMutex<LogFiles>>>>>,
    /// JoinHandle of the running stderr reader task. A restart joins the prior
    /// generation's reader before opening the log files: the reader's final
    /// `flush` can itself trip a rotation (the rename chain), and two readers
    /// holding independent `LogFiles` mutexes on the same fixed paths would
    /// race those renames.
    pub stderr_reader: StdMutex<Option<tokio::task::JoinHandle<()>>>,
    /// Serializes the whole workspace_ensure sequence (spawn → install).
    /// Without it, N concurrent first-start callers each spawn their own
    /// launcher. Under the lock, a later caller always observes a consistent
    /// state: no slot, or an installed slot.
    pub ensure_lock: Mutex<()>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            sidecar: Mutex::new(None),
            next_process_generation: AtomicU64::new(1),
            shutdown_initiated: AtomicBool::new(false),
            shutdown_lock: Mutex::new(()),
            log_files: Arc::new(StdMutex::new(None)),
            stderr_reader: StdMutex::new(None),
            ensure_lock: Mutex::new(()),
        }
    }
}

pub struct SharedSidecar {
    /// NDJSON frame writer. The reader task holds the other half of the
    /// connected socket via the Split writer; this channel lets `workspace_send`
    /// queue RPC lines without owning the socket directly.
    pub stdin_tx: mpsc::Sender<String>,
    /// Launcher process handle. `Some` until the launcher exits — in dev the
    /// launcher is the @taco-ai/cli (which exits after spawning the daemon
    /// bundle); in prod the launcher is the bundle itself in daemon mode (which
    /// stays alive until shutdown). Kept so `shutdown_sidecar` can send
    /// `control.shutdown` then SIGKILL as a fallback if the daemon doesn't
    /// exit within the grace window.
    pub launcher: Option<Child>,
    /// Generation counter — EOF on the NDJSON socket clears the slot only if
    /// the generation still matches (avoids an old reader wiping a freshly
    /// restarted daemon's handshake line).
    generation: u64,
}

struct PreparedSpawn {
    cmd: Command,
    socket_path: PathBuf,
    launcher_exits_on_ready: bool,
    stderr_log_path: PathBuf,
    log_files: Option<Arc<StdMutex<LogFiles>>>,
}

struct SpawnedLauncher {
    launcher: Child,
    generation: u64,
    stderr_reader_handle: Option<tokio::task::JoinHandle<()>>,
    socket_path: PathBuf,
    stderr_log_path: PathBuf,
    log_files: Option<Arc<StdMutex<LogFiles>>>,
}

/// macOS only: open the workspace directory once from this frontmost app
/// process. The first access to a TCC-protected ancestor (e.g. ~/Documents)
/// then surfaces the "allow access" consent prompt immediately as a modal.
/// Without this, the first access happens inside the background sidecar
/// process, and macOS defers that prompt to a banner tens of seconds later —
/// blocking session load until the user notices it. The grant covers the
/// whole app (sidecar child included), so the prompt appears at most once
/// per protected folder.
#[cfg(target_os = "macos")]
fn prewarm_workspace_access(cwd: &str) {
    if let Err(e) = std::fs::read_dir(cwd) {
        eprintln!("taco-desktop: workspace prewarm read_dir({cwd}) failed: {e}");
    }
}

/// Ensure the shared sidecar process exists. First call spawns; subsequent calls with any cwd
/// return immediately — the sidecar itself lazy-builds WorkspaceRuntime when it receives an
/// RPC with `params.workspace`, so Rust does nothing for new workspaces.
///
/// `cwd` is only used on the first spawn to decide the working directory in repo-source mode.
///
/// Sidecar spawn-time env (e.g. `TACO_DEBUG_LLM_PAYLOAD` from the Debug
/// tab's `debugMode` toggle) is read from `~/.taco/desktop.json` at every
/// spawn so prewarm, reconnect, and Apply & Restart all see the same
/// value — localStorage alone is unreachable from this Tauri command.
///
/// Rust is a pure byte pipe: every NDJSON line (including initialize responses) is forwarded
/// to the frontend verbatim as `sidecar-event`, and the frontend drives the handshake. A
/// late-attaching client just resends initialize — no replay mechanism is needed.
#[tauri::command]
pub(crate) async fn workspace_ensure(
    app: AppHandle,
    state: State<'_, AppState>,
    cwd: String,
) -> Result<(), String> {
    boot_trace::mark_rust_detail("ensure.enter", &cwd);
    // The TCC suspect: a synchronous read_dir on a protected ancestor (e.g.
    // ~/Documents) can stall here waiting on a consent decision, before the
    // ensure_lock is even taken. Timed separately so a stall here is
    // unambiguous rather than being attributed to the spawn below.
    #[cfg(target_os = "macos")]
    {
        let _p = boot_trace::Phase::new("ensure.prewarm_workspace_access");
        prewarm_workspace_access(&cwd);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = cwd;

    // Fast path for an already-installed connection.
    {
        let slot = state.sidecar.lock().await;
        if slot.as_ref().is_some() {
            boot_trace::mark_rust("ensure.slot_already_present");
            return Ok(());
        }
        if state.shutdown_initiated.load(Ordering::Acquire) {
            boot_trace::mark_rust("ensure.shutdown_initiated");
            return Err("sidecar shutting down".into());
        }
    }
    // Keep ownership through reap, spawn, connect and slot publication. Releasing
    // after spawn lets every workspace start another daemon while the slot is
    // still None; reaping outside the lock can also touch a newly-started owner.
    let _ensure_guard = {
        let _p = boot_trace::Phase::new("ensure.acquire_ensure_lock");
        state.ensure_lock.lock().await
    };
    {
        let slot = state.sidecar.lock().await;
        if slot.is_some() {
            boot_trace::mark_rust("ensure.slot_already_present_late");
            return Ok(());
        }
        if state.shutdown_initiated.load(Ordering::Acquire) {
            return Err("sidecar shutting down".into());
        }
    }
    {
        let _p = boot_trace::Phase::new("ensure.reap_stale");
        if let Ok(runtime_dir) = resolve_taco_runtime_dir(&app) {
            reap_at(&runtime_dir, &app, false);
        }
    }

    let prepared = prepare_spawn_command(&app, &state).await?;

    // Dispose may have begun while the command and environment were prepared.
    {
        let slot = state.sidecar.lock().await;
        if slot.as_ref().is_some() {
            boot_trace::mark_rust("ensure.slot_already_present_late");
            return Ok(());
        }
        if state.shutdown_initiated.load(Ordering::Acquire) {
            boot_trace::mark_rust("ensure.shutdown_initiated_pre_spawn");
            return Err("sidecar shutting down".into());
        }
    }

    let spawned = spawn_and_drain_stderr(&app, &state, prepared).await?;
    connect_and_publish(&app, &state, spawned).await
}

async fn prepare_spawn_command(app: &AppHandle, state: &AppState) -> Result<PreparedSpawn, String> {
    let resolution = {
        let _p = boot_trace::Phase::new("ensure.resolve_sidecar");
        resolve_sidecar(app)?
    };
    let socket_path = resolution.socket_path.clone();

    let mut cmd = Command::new(&resolution.program);
    for a in &resolution.args {
        cmd.arg(a);
    }
    if resolution.use_repo_source {
        let repo_root = find_repo_root();
        cmd.current_dir(&repo_root);
    }

    // Windows: hide the console that console-subsystem node.exe would
    // otherwise flash when the debug-build TACO.exe (itself a console
    // app) spawns `taco start`. Tokio's Command exposes creation_flags
    // as an inherent method — std::os::windows::process::CommandExt is
    // only for std::process::Command.
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    // Daemon-mode spawn: stdin / stdout are unused by the daemon (the bundle
    // reads from TACO_SOCKET and writes to the NDJSON socket), so we null them
    // out and capture stderr into a 4 KiB tail buffer so a launcher crash
    // surfaces in the returned error instead of a generic socket timeout.
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    cmd.env_clear();
    for key in PASSTHROUGH_ENV {
        if let Ok(v) = std::env::var(key) {
            cmd.env(key, v);
        }
    }
    // Debug builds additionally forward NODE_OPTIONS so V8 diagnostic flags
    // reach the daemon. Compiled out of release entirely — see
    // DEBUG_ONLY_PASSTHROUGH_ENV for why this is not unconditional.
    #[cfg(debug_assertions)]
    for key in DEBUG_ONLY_PASSTHROUGH_ENV {
        if let Ok(v) = std::env::var(key) {
            boot_trace::mark_rust_detail("ensure.debug_env_forwarded", &format!("{key}={v}"));
            cmd.env(key, v);
        }
    }
    let resolved_home = resolve_taco_home(app)?;
    cmd.env("TACO_HOME", &resolved_home);

    if let Some(resources) = &resolution.resources_root {
        cmd.env("TACO_SIDECAR_RESOURCES", resources);
    }

    for (key, value) in &resolution.extra_env {
        cmd.env(key, value);
    }
    // Spawn-time toggles live in `~/.taco/desktop.json`, written by the Debug
    // tab so every spawn path (prewarm, reconnect, Apply & Restart) reads one
    // authoritative source.
    let desktop_config = read_desktop_config(app);
    if desktop_config.debug_mode {
        cmd.env("TACO_DEBUG_LLM_PAYLOAD", "1");
    }
    let llm_dump_to_file = desktop_config.llm_dump_to_file;
    // The logs dir must exist regardless of the toggle: the daemon's own
    // stderr tee (`TACO_STDERR_LOG` → daemon.err.log, set below) does not
    // create its parent directory. Best-effort — `LogFiles::open` retries
    // this when the toggle is on.
    if let Err(e) = log_file::ensure_logs_dir(&resolved_home) {
        eprintln!("taco-desktop: failed to create logs dir: {e}");
    }
    // Wait for any previous generation's stderr reader to finish before
    // opening fresh log files so its final flush cannot race rotation renames.
    join_stderr_reader(state).await;

    // Per-process log files. Owned by the stderr reader (which clones the
    // Arc into its task below) and *only* published to `state.log_files`
    // on the winning-install path — aborting ensures must leave the field
    // untouched (see install_publish test). Opened only when the toggle is
    // on: `LogFiles::open` eagerly creates `llm-dump.log`, and an opted-out
    // user should not find the plaintext-target file in their home dir.
    // Open failure is best-effort: the reader falls back to a no-op tee.
    let log_files: Option<Arc<StdMutex<LogFiles>>> = if llm_dump_to_file {
        match LogFiles::open(&resolved_home) {
            Ok(files) => Some(Arc::new(StdMutex::new(files))),
            Err(e) => {
                eprintln!("taco-desktop: failed to open log files: {e}");
                None
            }
        }
    } else {
        None
    };
    // Tee daemon stderr to the same file launchd uses (best-effort).
    // The desktop spawn path does not go through launchd, so without
    // this the daemon's logs would only survive in the parent's captured
    // stderr buffer (capped at 4 KiB and lost on app quit).
    let stderr_log_path = resolved_home.join("logs").join("daemon.err.log");
    cmd.env("TACO_STDERR_LOG", &stderr_log_path);

    Ok(PreparedSpawn {
        cmd,
        socket_path,
        launcher_exits_on_ready: resolution.launcher_exits_on_ready,
        stderr_log_path,
        log_files,
    })
}

fn format_launcher_exit_error(
    status: std::process::ExitStatus,
    stderr_buf: &Arc<StdMutex<Vec<u8>>>,
) -> String {
    let mut captured = stderr_buf.lock().unwrap().clone();
    while captured
        .last()
        .is_some_and(|b| b.is_ascii_whitespace() || *b == 0)
    {
        captured.pop();
    }
    let stderr_tail = String::from_utf8_lossy(&captured).into_owned();
    format!(
        "sidecar launcher exited before binding socket (status: {}{})",
        status,
        if stderr_tail.is_empty() {
            String::new()
        } else {
            format!("; stderr: {}", stderr_tail)
        },
    )
}

async fn spawn_and_drain_stderr(
    app: &AppHandle,
    state: &AppState,
    prepared: PreparedSpawn,
) -> Result<SpawnedLauncher, String> {
    let PreparedSpawn {
        mut cmd,
        socket_path,
        launcher_exits_on_ready,
        stderr_log_path,
        log_files,
    } = prepared;
    let log_files_for_reader = log_files.clone();

    boot_trace::mark_rust("ensure.launcher_spawn");
    let mut launcher = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn sidecar launcher: {e}"))?;
    boot_trace::mark_rust_detail(
        "ensure.launcher_spawned",
        &format!("pid={:?}", launcher.id()),
    );
    let generation = state
        .next_process_generation
        .fetch_add(1, Ordering::Relaxed);

    // Drain the launcher's stderr two ways: (1) forward lines to the frontend
    // as batched `sidecar-log` Tauri events (50ms / 64-line flush) for the
    // Debug tab's LLM Dump panel and warning/error banner; (2) keep the last
    // 4 KiB in stderr_buf for error reporting on a non-zero launcher exit.
    let stderr_buf: Arc<StdMutex<Vec<u8>>> = Arc::new(StdMutex::new(Vec::with_capacity(4096)));
    let stderr_reader_handle = if let Some(stderr) = launcher.stderr.take() {
        let buf = Arc::clone(&stderr_buf);
        let app_for_stderr = app.clone();
        let log_files = log_files_for_reader;
        Some(tokio::spawn(async move {
            use tokio::time::MissedTickBehavior;
            let mut line_buf: Vec<u8> = Vec::with_capacity(512);
            let mut reader = BufReader::new(stderr);
            let mut batch: Vec<String> = Vec::with_capacity(64);
            let mut ticker = tokio::time::interval(Duration::from_millis(50));
            ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    read = reader.read_until(b'\n', &mut line_buf) => {
                        match read {
                            Ok(0) => {
                                // EOF: flush whatever is buffered, then exit.
                                if !batch.is_empty() {
                                    let _ = app_for_stderr.emit(
                                        "sidecar-log",
                                        serde_json::json!({ "lines": &batch }),
                                    );
                                }
                                break;
                            }
                            Ok(_) => {
                                // Tail buffer: append raw bytes (incl. newline).
                                {
                                    let mut g = buf.lock().unwrap();
                                    let room = 4096usize.saturating_sub(g.len());
                                    if room > 0 {
                                        if line_buf.len() > room {
                                            let start = line_buf.len() - room;
                                            g.extend_from_slice(&line_buf[start..]);
                                        } else {
                                            g.extend_from_slice(&line_buf);
                                        }
                                    }
                                }
                                let trimmed =
                                    line_buf.strip_suffix(b"\n").unwrap_or(&line_buf);
                                let line = String::from_utf8_lossy(trimmed).into_owned();
                                if !line.is_empty() {
                                    // Tee to llm-dump.log when the toggle is on
                                    // (log_files is only opened then) and the line
                                    // is a sidecar-emitted `[taco:llm]` payload.
                                    // Best-effort: a write error here only prints
                                    // to stderr, never aborts the reader task.
                                    if line.starts_with("[taco:llm]") {
                                        if let Some(lf) = log_files.as_ref() {
                                            let mut g = lf.lock().unwrap();
                                            if let Err(e) = g.llm.write_line(&line) {
                                                eprintln!(
                                                    "taco-desktop: llm-dump write failed: {e}"
                                                );
                                            }
                                        }
                                    }
                                    batch.push(line);
                                    if batch.len() >= 64 {
                                        let _ = app_for_stderr.emit(
                                            "sidecar-log",
                                            serde_json::json!({ "lines": &batch }),
                                        );
                                        batch.clear();
                                    }
                                }
                                line_buf.clear();
                            }
                            Err(_) => break,
                        }
                    }
                    _ = ticker.tick() => {
                        if !batch.is_empty() {
                            let _ = app_for_stderr.emit(
                                "sidecar-log",
                                serde_json::json!({ "lines": &batch }),
                            );
                            batch.clear();
                        }
                    }
                }
            }
        }))
    } else {
        None
    };

    // Wait for the daemon to bind the socket, racing against launcher exit.
    // Only a non-zero exit is a hard failure — exit 0 means the launcher
    // finished successfully, so give the socket poll a short 2s grace window.
    let _wait_phase = boot_trace::Phase::new("ensure.wait_for_daemon_socket");
    let wait_result = if launcher_exits_on_ready {
        // Short-lived CLI launcher (`taco start` in dev): it reaps any existing
        // dev daemon, spawns a fresh one, waits for the new socket, and exits 0.
        // Wait for the launcher to finish BEFORE probing the socket; racing
        // `wait_for_daemon_socket` against it connects to the old daemon 1ms
        // after spawn right before `taco start` kills it, causing a ping-pong
        // reconnect/reap loop.
        match tokio::time::timeout(Duration::from_secs(40), launcher.wait()).await {
            Err(_) => Err("sidecar launcher timed out after 40s".to_string()),
            Ok(Err(e)) => Err(format!("failed to wait on launcher: {e}")),
            Ok(Ok(status)) if !status.success() => {
                tokio::time::sleep(Duration::from_millis(50)).await;
                Err(format_launcher_exit_error(status, &stderr_buf))
            }
            Ok(Ok(_)) => wait_for_daemon_socket(&socket_path, Duration::from_millis(2_000)).await,
        }
    } else {
        tokio::select! {
            r = wait_for_daemon_socket(&socket_path, Duration::from_secs(15)) => r,
            exit = launcher.wait() => {
                match exit {
                    Err(e) => Err(format!("failed to wait on launcher: {e}")),
                    Ok(status) if !status.success() => {
                        // Real failure: capture stderr and surface immediately.
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        Err(format_launcher_exit_error(status, &stderr_buf))
                    }
                    Ok(_) => {
                        // Exit 0 — daemon should be up; one more short socket poll
                        // before we call it a failure.
                        wait_for_daemon_socket(&socket_path, Duration::from_millis(2_000)).await
                    }
                }
            }
        }
    };
    if let Err(e) = wait_result {
        launcher.kill().await.ok();
        launcher.wait().await.ok();
        abort_stderr_reader(stderr_reader_handle).await;
        return Err(enrich_startup_error(e, &stderr_log_path));
    }

    Ok(SpawnedLauncher {
        launcher,
        generation,
        stderr_reader_handle,
        socket_path,
        stderr_log_path,
        log_files,
    })
}

async fn connect_and_publish(
    app: &AppHandle,
    state: &AppState,
    spawned: SpawnedLauncher,
) -> Result<(), String> {
    let SpawnedLauncher {
        mut launcher,
        generation,
        stderr_reader_handle,
        socket_path,
        stderr_log_path,
        log_files,
    } = spawned;

    // Belt-and-suspenders: if connecting fails after readiness, kill the
    // launcher so the next ensure() starts from a clean baseline without
    // leaking an orphan.
    let conn = {
        let _p = boot_trace::Phase::new("ensure.connect_daemon_socket");
        match connect_daemon_socket(&socket_path).await {
            Ok(c) => c,
            Err(e) => {
                launcher.kill().await.ok();
                launcher.wait().await.ok();
                abort_stderr_reader(stderr_reader_handle).await;
                return Err(enrich_startup_error(e, &stderr_log_path));
            }
        }
    };
    let (mut read_half, mut write_half) = tokio::io::split(conn);

    // Writer task: `workspace_send` queues NDJSON frames on stdin_tx; we
    // write each one + \n to the socket. Closing stdin_tx (the launcher
    // going away) ends the loop.
    let (tx, mut rx) = mpsc::channel::<String>(64);
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if write_half.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if write_half.write_all(b"\n").await.is_err() {
                break;
            }
        }
    });

    // Reader task: every NDJSON frame from the socket is forwarded to the
    // frontend as `sidecar-event`. Rust stays a dumb byte pipe — the frontend
    // drives the initialize handshake itself, so there is no first-frame
    // special-casing to maintain.
    let app_for_reader = app.clone();
    let reader_handle = tokio::spawn(async move {
        let mut reader = BufReader::new(&mut read_half).lines();
        loop {
            match reader.next_line().await {
                Ok(Some(line)) => {
                    let _ =
                        app_for_reader.emit("sidecar-event", serde_json::json!({ "line": line }));
                }
                Ok(None) => break,
                Err(e) => {
                    eprintln!("taco-desktop NDJSON read error: {e}");
                    break;
                }
            }
        }

        // Socket EOF ⇒ daemon exited. Generation match guards against
        // clobbering a freshly restarted daemon's slot.
        let dead = {
            let state = app_for_reader.state::<AppState>();
            let mut slot = state.sidecar.lock().await;
            let matches_generation = slot
                .as_ref()
                .map(|s| s.generation == generation)
                .unwrap_or(false);
            if matches_generation {
                slot.take()
            } else {
                None
            }
        };
        if dead.is_some() {
            let _ = app_for_reader.emit("sidecar-exited", serde_json::json!({ "code": null }));
        }
    });

    // Dispose can still interrupt an ensure while it holds ensure_lock.
    // Do not publish the connection if shutdown began during startup.
    let mut slot = state.sidecar.lock().await;
    if state.shutdown_initiated.load(Ordering::Acquire) {
        drop(slot);
        drop(tx);
        launcher.kill().await.ok();
        launcher.wait().await.ok();
        std::mem::drop(reader_handle);
        abort_stderr_reader(stderr_reader_handle).await;
        return Err("sidecar shutting down".into());
    }
    if slot.as_ref().is_some() {
        boot_trace::mark_rust("ensure.slot_install_lost_race");
        drop(slot);
        drop(tx);
        launcher.kill().await.ok();
        launcher.wait().await.ok();
        std::mem::drop(reader_handle);
        abort_stderr_reader(stderr_reader_handle).await;
        return Ok(());
    }

    // Winning install: publish `state.log_files` here only on the winning path
    // so aborting ensures leave the field untouched (matches the
    // install_publish invariant).
    *slot = Some(SharedSidecar {
        stdin_tx: tx,
        launcher: Some(launcher),
        generation,
    });
    if let Some(lf) = log_files {
        *state.log_files.lock().unwrap() = Some(lf);
    }
    *state.stderr_reader.lock().unwrap() = stderr_reader_handle;
    boot_trace::mark_rust("ensure.slot_installed");
    Ok(())
}

/// Read the last `max_lines` non-empty lines from at most the trailing
/// `max_bytes` of a log file. Bounded O(1) read so a multi-MB log never stalls
/// error reporting.
fn read_log_tail(path: &Path, max_lines: usize, max_bytes: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len == 0 {
        return None;
    }
    let start = len.saturating_sub(max_bytes);
    if start > 0 {
        file.seek(SeekFrom::Start(start)).ok()?;
    }
    let mut buf = Vec::with_capacity((len - start) as usize);
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.trim().is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    // If we started mid-line due to byte truncation, drop the partial first line.
    if start > 0 && lines.len() > 1 {
        lines.remove(0);
    }
    let skip = lines.len().saturating_sub(max_lines);
    let tail = lines[skip..].join("\n");
    if tail.is_empty() {
        None
    } else {
        Some(tail)
    }
}

/// Append the trailing lines of `daemon.err.log` to a startup error so users
/// and developers can see why the sidecar failed without hunting for logs.
fn enrich_startup_error(err: String, stderr_log_path: &Path) -> String {
    match read_log_tail(stderr_log_path, 25, 8192) {
        Some(tail) if !err.contains(&tail) => format!(
            "{err}\n--- daemon.err.log tail ({}) ---\n{tail}",
            stderr_log_path.display()
        ),
        _ => err,
    }
}

/// Cancel an unpublished stderr reader task and wait until it exits so its
/// `LogFiles` handle cannot outlive a failed or superseded `workspace_ensure`.
async fn abort_stderr_reader(handle: Option<tokio::task::JoinHandle<()>>) {
    if let Some(h) = handle {
        h.abort();
        let _ = h.await;
    }
}

/// Wait for the previous stderr reader task to finish so its final `flush`
/// cannot race a new `LogFiles::open` on the same fixed paths. Bounded by a
/// short timeout so an inherited stderr fd cannot wedge restarts or shutdown.
async fn join_stderr_reader(state: &AppState) {
    let prev = state.stderr_reader.lock().unwrap().take();
    if let Some(mut handle) = prev {
        tokio::select! {
            _ = &mut handle => {}
            _ = tokio::time::sleep(Duration::from_secs(2)) => {
                handle.abort();
                let _ = handle.await;
            }
        }
    }
}

/// All workspaces share one stdin — the request body carries `params.workspace`
/// and the sidecar routes it.
#[tauri::command]
pub(crate) async fn workspace_send(state: State<'_, AppState>, line: String) -> Result<(), String> {
    let tx = {
        let slot = state.sidecar.lock().await;
        slot.as_ref()
            .map(|s| s.stdin_tx.clone())
            .ok_or("sidecar not started")?
    };
    tx.send(line).await.map_err(|e| format!("send failed: {e}"))
}

/// Kill the shared sidecar process — the landing point for the frontend's `client.dispose()`
/// / restartSidecar.
#[tauri::command]
pub(crate) async fn workspace_dispose_all(app: AppHandle) -> Result<(), String> {
    shutdown_sidecar(&app, true).await;
    Ok(())
}

/// Relaunch after an update. Tauri's restart exit event cannot be prevented,
/// so sidecar teardown must complete before requesting it.
#[tauri::command]
pub(crate) async fn restart_desktop(app: AppHandle) {
    if EXIT_GATE.swap(true, Ordering::SeqCst) {
        return;
    }
    finish_desktop_exit(
        &app.state::<AppState>(),
        shutdown_sidecar(&app, false),
        || {
            app.request_restart();
        },
    )
    .await;
}

pub(crate) async fn finish_desktop_exit(
    state: &AppState,
    shutdown: impl Future<Output = ()>,
    exit: impl FnOnce(),
) {
    // Let an in-flight startup publish its sidecar so shutdown can find it.
    let _ensure_guard = state.ensure_lock.lock().await;
    shutdown.await;
    exit();
}

/// Gracefully stop the shared sidecar child. Only a regular disposal can reconnect.
///
/// Teardown order lets the daemon clean up its own sockets + pid file before
/// any signal lands:
///   1. Set `shutdown_initiated` so concurrent `workspace_ensure` aborts.
///   2. Take the slot; drop `stdin_tx` so the writer task flushes pending frames.
///   3. Send `control.shutdown` to the control socket and wait up to 3s for exit.
///   4. Reap via the pid file on Unix for dev-mode orphans or wedged daemons.
///   5. As a final fallback, kill the launcher handle directly.
///   6. Reset the shutdown flag only if the desktop will remain running.
pub(crate) async fn shutdown_sidecar(app: &tauri::AppHandle, allow_reconnect: bool) {
    let state = app.state::<AppState>();
    let _shutdown_guard = state.shutdown_lock.lock().await;
    // Set the flag before taking the slot so an in-flight ensure aborts before
    // publishing. With the shutdown lock held, true means final teardown already ran.
    if state.shutdown_initiated.swap(true, Ordering::AcqRel) {
        return;
    }
    let dead = {
        let mut slot = state.sidecar.lock().await;
        slot.take()
    };
    if let Some(mut s) = dead {
        drop(s.stdin_tx);
        // Compute the control socket path so we can ask the daemon to
        // shut itself down. Resolved lazily -- failure to resolve
        // the daemon runtime directory just means we skip the control.shutdown
        // step and fall through to the reap path.
        let control_path = resolve_taco_runtime_dir(app)
            .ok()
            .map(|runtime_dir| control_socket_path(&runtime_dir));
        if let Some(control) = control_path {
            // Best-effort: 3s window for control.shutdown to land.
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                send_control_shutdown(control.clone()),
            )
            .await;
            // control.shutdown is ack-then-async-teardown: wait until the
            // control socket stops accepting connections before returning so
            // the next ensure spawns a fresh process rather than reusing the
            // dying daemon.
            #[cfg(unix)]
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                wait_for_control_socket_gone(control),
            )
            .await;
        }
        #[cfg(unix)]
        {
            // Reap covers the dev-mode orphan (CLI launcher already exited;
            // daemon detached and unreachable via launcher handle) and the
            // rare prod case where the daemon is wedged and ignored
            // control.shutdown.
            if let Ok(runtime_dir) = resolve_taco_runtime_dir(app) {
                reap_at(&runtime_dir, app, false);
            }
        }
        // Final fallback: kill the launcher handle directly. In dev
        // this is the CLI (already exited; kill is a no-op); in prod
        // this is the daemon bundle itself.
        if let Some(mut launcher) = s.launcher.take() {
            match tokio::time::timeout(Duration::from_secs(3), launcher.wait()).await {
                Ok(_) => {}
                Err(_) => {
                    let _ = launcher.kill().await;
                    let _ = launcher.wait().await;
                }
            }
        }
    }
    join_stderr_reader(&state).await;
    if allow_reconnect {
        state.shutdown_initiated.store(false, Ordering::Release);
    }
}

/// The sidecar version this desktop would spawn — the expectation for the
/// reap freshness gate. Debug reads the repo's `packages/sidecar/package.json`;
/// release reads the staged bundle's `manifest.json` (`sidecarVersion`,
/// written by buildRuntime.mjs and staged by stageSidecar.mjs). Unreadable
/// → `None`, which disables the gate: reaping on every launch because a
/// metadata file went missing is worse than occasionally reusing an old
/// daemon.
fn expected_sidecar_version(app: &tauri::AppHandle) -> Option<String> {
    let raw = if cfg!(debug_assertions) {
        std::fs::read_to_string(
            find_repo_root()
                .join("packages")
                .join("sidecar")
                .join("package.json"),
        )
        .ok()?
    } else {
        let manifest = app
            .path()
            .resource_dir()
            .ok()?
            .join("sidecar")
            .join("manifest.json");
        std::fs::read_to_string(strip_win_verbatim(&manifest)).ok()?
    };
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let key = if cfg!(debug_assertions) {
        "version"
    } else {
        "sidecarVersion"
    };
    value.get(key)?.as_str().map(String::from)
}

pub(crate) fn reap_at(runtime_dir: &Path, app: &tauri::AppHandle, force: bool) {
    use crate::daemon_reap::{
        compute_install_id, daemon_runtime_paths, force_reap, reap_previous_daemon, ReapInputs,
    };
    let (pid_file, socket_path, control_socket_path) = daemon_runtime_paths(runtime_dir);
    // Mirror `resolve_sidecar`'s resources_root priority: debug uses repo source,
    // release uses Tauri's resource_dir.
    let resources_root = if cfg!(debug_assertions) {
        let root = find_repo_root();
        root.join("packages")
            .join("sidecar")
            .join("src")
            .to_string_lossy()
            .into_owned()
    } else {
        app.path()
            .resource_dir()
            .ok()
            .map(|p| p.join("sidecar").to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    let taco_home = match resolve_taco_home(app) {
        Ok(home) => home,
        Err(_) => return,
    };
    let own_install_id = compute_install_id(&resources_root, &taco_home.to_string_lossy());
    let expected_version = expected_sidecar_version(app);
    let inputs = ReapInputs {
        pid_file,
        socket_path,
        control_socket_path,
        own_install_id: &own_install_id,
        expected_sidecar_version: expected_version.as_deref(),
    };
    let outcome = if force {
        force_reap(&inputs)
    } else {
        reap_previous_daemon(&inputs)
    };
    let label = if force { "force_reap" } else { "reap" };
    eprintln!("taco-desktop: {label} outcome = {:?}", outcome);
}

/// Auto-register the sidecar as an OS-level service on first run.
/// Registration is best-effort so startup remains available when a platform
/// launcher or optional service manager is unavailable.
fn should_auto_install_daemon_service(debug: bool) -> bool {
    !debug
}

/// Kick off the shared daemon spawn during app setup, overlapping its boot
/// with the webview's own load. `ensure_lock` serializes this prewarm with the
/// frontend's first `workspace_ensure`, so the command either finds the
/// installed slot or waits for (rather than racing) this spawn.
pub(crate) fn prewarm_daemon(app: &tauri::AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        boot_trace::mark_rust("prewarm.task_start");
        let cwd = {
            let _p = boot_trace::Phase::new("prewarm.target_cwd");
            prewarm_target_cwd(&handle).await
        };
        if cwd.is_empty() {
            boot_trace::mark_rust("prewarm.cwd_unresolved");
            return;
        }
        boot_trace::mark_rust_detail("prewarm.cwd", &cwd);
        let state = handle.state::<AppState>();
        let _p = boot_trace::Phase::new("prewarm.workspace_ensure");
        if let Err(e) = workspace_ensure(handle.clone(), state, cwd).await {
            // Best-effort: the frontend's first ensure surfaces the real
            // error to the UI; this log is for `tauri:dev` users.
            eprintln!("taco-desktop: daemon prewarm failed: {e}");
        }
    });
}

/// Resolve the cwd the prewarm should service, preferring `workspaces.active`
/// from `~/.taco/desktop.json` and falling back to `$TACO_HOME/workspace`.
async fn prewarm_target_cwd(app: &tauri::AppHandle) -> String {
    #[cfg(unix)]
    {
        if let Some(cwd) = read_active_cwd_from_desktop_json(app) {
            boot_trace::mark_rust_detail("prewarm.cwd_source", "desktop.json.active");
            return cwd;
        }
    }
    match default_workspace_dir(app.clone()).await {
        Ok(dir) => {
            boot_trace::mark_rust_detail("prewarm.cwd_source", "default_workspace_dir");
            dir
        }
        Err(_) => {
            boot_trace::mark_rust("prewarm.cwd_source_failed");
            String::new()
        }
    }
}

/// Read `workspaces.active` from `~/.taco/desktop.json`. Returns None on any
/// failure (missing file, malformed JSON, missing key, directory gone) so
/// the caller can fall back without surfacing an error to the user.
#[cfg(unix)]
fn read_active_cwd_from_desktop_json(app: &tauri::AppHandle) -> Option<String> {
    let cwd = read_desktop_config(app).active_workspace?;
    if cwd.is_empty() || !Path::new(&cwd).exists() {
        return None;
    }
    Some(cwd)
}

pub(crate) fn ensure_daemon_installed(app: &tauri::App) -> tauri::Result<()> {
    // Development starts its own repo-source daemon from `workspace_ensure`.
    // Never run `taco install` from a debug build: install rewrites and
    // reloads the user's launchd/schtasks service asynchronously, which can
    // evict a release daemon while the WebView is connecting to its socket.
    // Production builds retain the automatic service registration behavior.
    if !should_auto_install_daemon_service(cfg!(debug_assertions)) {
        return Ok(());
    }
    let runtime_dir = match resolve_taco_runtime_dir(app.handle()) {
        Ok(dir) => dir,
        Err(_) => return Ok(()),
    };
    // Force reap BEFORE install: the install flow is about to bounce
    // launchd / schtasks, so any daemon currently holding our runtime
    // dir — even our own, even if its control socket still pings — must
    // die pre-emptively.
    reap_at(&runtime_dir, app.handle(), true);
    let control = control_socket_path(&runtime_dir);
    if control_socket_present(&control) {
        return Ok(());
    }
    let Some(launcher) = resolve_install_launcher(app) else {
        return Ok(());
    };
    let mut cmd = std::process::Command::new(&launcher.program);
    for arg in &launcher.prefix_args {
        cmd.arg(arg);
    }
    cmd.arg("install");
    for (key, value) in &launcher.env {
        cmd.env(key, value);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Windows: the bundled node + `taco install` are console-subsystem.
    // Hide the window so first-run registration doesn't flash a cmd.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    // Best-effort: surface the failure on stderr for `pnpm tauri:dev`
    // users but never block the setup hook on it.
    if let Err(e) = cmd.spawn() {
        eprintln!("taco-desktop: failed to spawn `taco install`: {e}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        enrich_startup_error, finish_desktop_exit, should_auto_install_daemon_service, AppState,
    };

    #[tokio::test]
    async fn desktop_exit_waits_for_sidecar_startup_and_shutdown() {
        use std::cell::Cell;
        use std::future::Future;
        use std::task::{Context, Waker};

        let state = AppState::default();
        let startup = state.ensure_lock.lock().await;
        let (finish_shutdown, shutdown_done) = tokio::sync::oneshot::channel();
        let shutdown_started = Cell::new(false);
        let restarted = Cell::new(false);
        let mut exit = std::pin::pin!(finish_desktop_exit(
            &state,
            async {
                shutdown_started.set(true);
                shutdown_done.await.unwrap();
            },
            || restarted.set(true),
        ));
        let mut cx = Context::from_waker(Waker::noop());

        assert!(exit.as_mut().poll(&mut cx).is_pending());
        assert!(!shutdown_started.get());
        assert!(!restarted.get());

        drop(startup);
        assert!(exit.as_mut().poll(&mut cx).is_pending());
        assert!(shutdown_started.get());
        assert!(!restarted.get());

        finish_shutdown.send(()).unwrap();
        assert!(exit.as_mut().poll(&mut cx).is_ready());
        assert!(restarted.get());
    }

    #[test]
    fn service_management_is_disabled_for_debug_builds_only() {
        assert!(!should_auto_install_daemon_service(true));
        assert!(should_auto_install_daemon_service(false));
    }

    #[test]
    fn enrich_startup_error_appends_bounded_daemon_log_tail() {
        let dir = std::env::temp_dir().join(format!("taco-log-tail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("daemon.err.log");
        let lines: Vec<String> = (1..=40).map(|i| format!("error line {i}")).collect();
        std::fs::write(&log_path, lines.join("\n")).unwrap();

        let enriched = enrich_startup_error("launcher timed out".to_string(), &log_path);
        assert!(enriched.contains("launcher timed out"));
        assert!(enriched.contains("daemon.err.log tail"));
        assert!(enriched.contains("error line 40"));
        assert!(enriched.contains("error line 16"));
        assert!(!enriched.contains("error line 15\n"));

        let missing =
            enrich_startup_error("launcher timed out".to_string(), &dir.join("missing.log"));
        assert_eq!(missing, "launcher timed out");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
