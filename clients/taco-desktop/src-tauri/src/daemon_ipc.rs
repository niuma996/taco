//! Daemon NDJSON and control-socket IPC helpers.

use std::path::{Path, PathBuf};
use std::time::Duration;

/// Platform-specific NDJSON socket type. `UnixStream` on macOS /
/// Linux; `NamedPipeClient` on Windows. Both implement tokio's AsyncRead +
/// AsyncWrite so `tokio::io::split` produces a (ReadHalf, WriteHalf) pair.
#[cfg(unix)]
pub(crate) type DaemonStream = tokio::net::UnixStream;

#[cfg(windows)]
pub(crate) type DaemonStream = tokio::net::windows::named_pipe::NamedPipeClient;

/// Open a non-blocking connection to the daemon's NDJSON socket.
pub(crate) async fn connect_daemon_socket(path: &Path) -> Result<DaemonStream, String> {
    #[cfg(unix)]
    {
        tokio::net::UnixStream::connect(path)
            .await
            .map_err(|e| format!("unix socket connect {} failed: {e}", path.display()))
    }
    #[cfg(windows)]
    {
        // tokio 1.53 named-pipe client API: the builder is
        // `ClientOptions` (not `NamedPipeClientOptions`), and `open()`
        // returns an already-connected handle — `CreateFileW` on a pipe
        // client either connects immediately or fails with
        // `ERROR_PIPE_BUSY`, so there is no separate `connect()` step
        // on the client (the `connect()` method lives on
        // `NamedPipeServer`).
        let client = tokio::net::windows::named_pipe::ClientOptions::new()
            .open(path)
            .map_err(|e| format!("named pipe open {} failed: {e}", path.display()))?;
        Ok(client)
    }
}

/// On Unix, `connect()` returns `ConnectionRefused` (ECONNREFUSED) when the
/// socket file exists but no listener is bound — the signature of a crashed
/// daemon that didn't unlink on exit. Unlink the entry so the launcher /
/// daemon can bind again. Returns true if a stale file was removed.
///
/// On Windows, named pipes are kernel objects without filesystem entries, so
/// nothing to clean up — the launcher sidecar self-cleans.
#[cfg(unix)]
async fn clear_stale_socket(path: &Path) -> bool {
    let probe = connect_daemon_socket(path).await;
    if let Err(_e) = probe {
        // Any error on a Unix socket that already has a file on disk means
        // stale: ENOENT (file vanished mid-probe), ECONNREFUSED (no listener),
        // EACCES (mode bit mismatch, recoverable on next start). Unlink is
        // idempotent under ENOENT — the `remove_file` call below swallows it.
        if path.exists() {
            match tokio::fs::remove_file(path).await {
                Ok(()) => return true,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
                Err(e) => {
                    eprintln!(
                        "taco-desktop: failed to remove stale socket {}: {e}",
                        path.display()
                    );
                    return false;
                }
            }
        }
    }
    false
}

#[cfg(not(unix))]
async fn clear_stale_socket(_path: &Path) -> bool {
    false
}

/// Ceiling for the NDJSON liveness probe's reply. The daemon answers an
/// unknown method from its handler registry without touching disk, a model,
/// or a subprocess, so a healthy one replies in single-digit milliseconds even
/// mid-boot. 2s is generous enough to absorb a loaded machine while still
/// failing fast against a daemon whose event loop is starved.
const NDJSON_PROBE_TIMEOUT: Duration = Duration::from_millis(2_000);

/// Confirm the listener on `path` is actually serving NDJSON, not merely
/// bound. `connect()` succeeds as long as the kernel's listen queue exists,
/// which stays true while the owning process is alive but no longer turning
/// its event loop — a daemon in a GC death spiral accepts connections and
/// answers nothing. Treating connect-success as readiness is what let
/// `ensure` install such a daemon and leave the sidebar empty for ~50s:
/// five `session.list` calls burned the full 15s `FAST_RPC_TIMEOUT_MS`
/// before EOF surfaced the truth.
///
/// The probe sends one frame and requires *any* reply. `initialize` is
/// NOT used: it is a stateful handshake the frontend owns, and completing
/// it here would leave the daemon believing this throwaway connection is
/// the initialized client. A dummy method trips the pre-handshake guard
/// and returns `not_initialized` — a good pong, since producing it means
/// read loop, JSON parse, and writer are all still scheduled.
async fn probe_daemon_ndjson(conn: &mut DaemonStream) -> Result<(), String> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    // Must be JSON-RPC 2.0. Without `jsonrpc` the daemon answers Invalid
    // Request and never reaches the pre-handshake guard this probe uses as
    // proof the read loop is scheduled.
    let frame = "{\"jsonrpc\":\"2.0\",\"id\":\"__desktop_liveness_probe\",\"method\":\"__liveness__\",\"params\":{}}\n";
    let io = async {
        conn.write_all(frame.as_bytes())
            .await
            .map_err(|e| format!("probe write failed: {e}"))?;
        let mut line = String::new();
        let n = BufReader::new(conn)
            .read_line(&mut line)
            .await
            .map_err(|e| format!("probe read failed: {e}"))?;
        if n == 0 {
            return Err("probe saw EOF (daemon closed the connection)".to_string());
        }
        Ok(())
    };
    match tokio::time::timeout(NDJSON_PROBE_TIMEOUT, io).await {
        Ok(r) => r,
        Err(_) => Err(format!(
            "daemon accepted the connection but did not answer within {}ms",
            NDJSON_PROBE_TIMEOUT.as_millis()
        )),
    }
}

/// Poll the daemon socket (with backoff) until it answers an NDJSON probe or
/// the deadline expires. Mirrors packages/cli/lib/start.ts `waitForSocket`
/// so the launcher and the desktop agree on the "ready" heuristic.
///
/// Readiness requires a round-trip, not just a successful `connect()` — see
/// `probe_daemon_ndjson` for why the weaker check silently installed wedged
/// daemons. On first failure we proactively clear any stale socket file (the
/// sidecar's own startup probe does the same in `probeNdjsonSocket`): a
/// crashed daemon's socket would let `connect()` succeed against a ghost
/// listener, the next NDJSON read sees EOF, and the UI stalls silently.
pub(crate) async fn wait_for_daemon_socket(path: &Path, timeout: Duration) -> Result<(), String> {
    let probe_interval = Duration::from_millis(50);
    let deadline = tokio::time::Instant::now() + timeout;
    let mut stale_checked = false;
    loop {
        match connect_daemon_socket(path).await {
            Ok(mut conn) => match probe_daemon_ndjson(&mut conn).await {
                Ok(()) => return Ok(()),
                Err(e) => {
                    // Bound but not serving. Retrying is still worthwhile: a
                    // daemon mid-boot can accept before its handler registry
                    // is reachable, and the caller's deadline decides when to
                    // give up. Do NOT unlink here — the socket has a live
                    // owner, so removing the file would strand it while the
                    // next bind races the same inode. `reap_previous_daemon`
                    // owns killing a wedged daemon.
                    if tokio::time::Instant::now() >= deadline {
                        return Err(format!(
                            "daemon socket {} bound but not serving within {}ms ({e})",
                            path.display(),
                            timeout.as_millis()
                        ));
                    }
                    tokio::time::sleep(probe_interval).await;
                }
            },
            Err(e) => {
                if !stale_checked {
                    if clear_stale_socket(path).await {
                        eprintln!(
                            "taco-desktop: removed stale socket at {} ({}); retrying",
                            path.display(),
                            e
                        );
                    }
                    stale_checked = true;
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(format!(
                        "daemon socket {} not ready within {}ms (last error: {e})",
                        path.display(),
                        timeout.as_millis()
                    ));
                }
                tokio::time::sleep(probe_interval).await;
            }
        }
    }
}

/// Poll the control socket until it stops accepting connections — i.e. the
/// daemon finished its async teardown and exited. Returns on the first failed
/// connect; callers wrap this in a timeout. Unix-only (named-pipe daemons on
/// Windows go through the service manager, not this path).
#[cfg(unix)]
pub(crate) async fn wait_for_control_socket_gone(path: PathBuf) {
    use tokio::net::UnixStream;
    loop {
        if UnixStream::connect(&path).await.is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Send `control.shutdown` to the daemon's control socket and read the
/// ack. Returns Ok if the daemon responded within the caller's timeout;
/// any error means "didn't ack in time" and the caller should fall
/// through to reap/kill.
pub(crate) async fn send_control_shutdown(path: PathBuf) -> Result<(), String> {
    #[cfg(unix)]
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixStream;
        let mut stream = UnixStream::connect(&path)
            .await
            .map_err(|e| format!("connect {} failed: {e}", path.display()))?;
        stream
            .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"control.shutdown\",\"id\":1}\n")
            .await
            .map_err(|e| format!("write failed: {e}"))?;
        let mut buf = [0u8; 256];
        let _ = tokio::time::timeout(Duration::from_secs(1), stream.read(&mut buf)).await;
        // Either an ack or EOF is success -- the daemon flushes the
        // reply then exits, so any read completion means shutdown was
        // accepted.
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        // Windows: control.shutdown is sent via a JSON-RPC frame over
        // the named pipe. The CLI's `taco stop` already exercises this;
        // the desktop's shutdown path defers to launchd/schtasks on
        // Windows. Reserved for the future case where the desktop
        // runs without a service manager (dev mode).
        Ok(())
    }
}

/// Probe whether a sidecar daemon is currently bound to the control socket.
///
/// Unix: previously used `Path::exists()`, which could not tell a live
/// listener from a stale socket file left by a crashed daemon. We now
/// attempt to connect: a successful connect proves a listener is bound,
/// ECONNREFUSED proves the file is stale (caller should reap + reinstall),
/// and ENOENT means no daemon has ever run on this $TACO_HOME.
///
/// Windows: named pipes do not leave filesystem entries, so the probe is
/// `OpenOptions::open()` -- succeeds iff a server is bound.
pub(crate) fn control_socket_present(control: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixStream;
        if !control.exists() {
            return false;
        }
        match UnixStream::connect(control) {
            Ok(s) => {
                // Drop immediately -- we only need to know a listener exists.
                drop(s);
                true
            }
            Err(_) => false,
        }
    }
    #[cfg(windows)]
    {
        std::fs::OpenOptions::new().read(true).open(control).is_ok()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::wait_for_daemon_socket;
    use std::path::PathBuf;

    /// A listener that accepts and then answers one line per connection, i.e.
    /// a healthy daemon as far as the liveness probe can tell.
    fn spawn_replying_listener(path: PathBuf) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let listener = tokio::net::UnixListener::bind(&path).unwrap();
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
                    let mut line = String::new();
                    let (r, mut w) = sock.split();
                    if BufReader::new(r).read_line(&mut line).await.is_ok() {
                        let _ = w
                            .write_all(
                                b"{\"jsonrpc\":\"2.0\",\"id\":\"x\",\"error\":{\"code\":-32601,\"message\":\"unknown\"}}\n",
                            )
                            .await;
                    }
                });
            }
        })
    }

    /// The regression this probe exists for: a listener that accepts the
    /// connection and then never answers. `connect()` succeeds against it, so
    /// the old connect-only check reported "ready" and the caller installed a
    /// daemon that could not serve a single RPC.
    fn spawn_silent_listener(path: PathBuf) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let listener = tokio::net::UnixListener::bind(&path).unwrap();
            let mut held = Vec::new();
            loop {
                let Ok((sock, _)) = listener.accept().await else {
                    return;
                };
                // Hold the socket open: dropping it would send EOF, which the
                // probe correctly reports as a failure for a different reason.
                held.push(sock);
            }
        })
    }

    #[tokio::test]
    async fn wait_for_daemon_socket_accepts_a_daemon_that_answers() {
        let dir = std::env::temp_dir().join(format!("taco-probe-ok-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("sidecar.sock");
        let listener = spawn_replying_listener(sock.clone());
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        let result = wait_for_daemon_socket(&sock, std::time::Duration::from_secs(2)).await;
        assert!(
            result.is_ok(),
            "a replying daemon must be seen as ready: {result:?}"
        );

        listener.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wait_for_daemon_socket_rejects_a_bound_but_silent_daemon() {
        let dir = std::env::temp_dir().join(format!("taco-probe-silent-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("sidecar.sock");
        let listener = spawn_silent_listener(sock.clone());
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        // Deadline below NDJSON_PROBE_TIMEOUT so the outer loop, not the
        // per-probe timeout, is what gives up — this is the cold-start shape.
        let result = wait_for_daemon_socket(&sock, std::time::Duration::from_millis(300)).await;
        assert!(
            result.is_err(),
            "a daemon that accepts but never answers must NOT be reported ready"
        );
        assert!(
            sock.exists(),
            "the socket has a live owner; the probe must not unlink it"
        );

        listener.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wait_for_daemon_socket_reports_an_absent_socket() {
        let dir = std::env::temp_dir().join(format!("taco-probe-absent-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("sidecar.sock");

        let result = wait_for_daemon_socket(&sock, std::time::Duration::from_millis(200)).await;
        assert!(result.is_err(), "no listener at all must fail");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
