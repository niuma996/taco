/*!
 * Tauri 2 entry — spawn sidecar + expose invoke commands to the React side.
 *
 * One sidecar subprocess per process. Rust only owns the process lifecycle
 * and the stdio byte pipes; the sidecar itself routes by `params.workspace`
 * and lazy-builds WorkspaceRuntime, so multiple workspaces don't need
 * multiple processes. Rust does NOT parse protocol frames — stdout lines
 * are forwarded verbatim as the Tauri event `sidecar-event {line}`, and the
 * frontend dispatcher decides which workspace the frame belongs to from
 * its fields.
 */

use std::sync::atomic::Ordering;
use tauri::Manager;
use tauri_plugin_fs::FsExt;

pub mod log_file;
pub use log_file::LogFiles;

pub mod artifact_protocol;
pub mod boot_trace;
mod daemon_ipc;
mod daemon_reap;
mod desktop_commands;
mod paths;
mod sidecar_launcher;
mod sidecar_lifecycle;
mod window_shell;
/// Test-only re-exports for the daemon_reap integration test under
/// `tests/daemon_reap.rs`. Hidden from the public docs because the
/// symbols are crate-internal helpers, not a stable API.
#[cfg(unix)]
#[doc(hidden)]
pub mod daemon_reap_test {
    pub use crate::daemon_reap::__test_only::*;
}
pub mod upgrade_commands;

pub use sidecar_lifecycle::{AppState, SharedSidecar};

use crate::paths::{resolve_taco_home, resolve_taco_runtime_dir};
use crate::sidecar_lifecycle::{
    ensure_daemon_installed, finish_desktop_exit, prewarm_daemon, reap_at, shutdown_sidecar,
    EXIT_GATE,
};
#[cfg(all(target_os = "macos", debug_assertions))]
use crate::window_shell::apply_dev_dock_icon;
use crate::window_shell::{build_main_window, build_tray, focus_main};

pub fn run() {
    // First statement: fixes the zero point for every boot offset and opens
    // <TACO_HOME>/logs/boot.log before any phase can stall.
    boot_trace::init();
    boot_trace::mark_rust("run.enter");
    let app = tauri::Builder::default()
        .register_uri_scheme_protocol("taco-artifact", artifact_protocol::handle)
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // Second launch of the UI: surface the existing window instead of
            // spinning up a duplicate process.
            focus_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState::default())
        .setup(|app| {
            // These run SEQUENTIALLY on the setup thread, and
            // prewarm_daemon (which starts the daemon) is last — so anything
            // that blocks in an earlier phase delays the daemon spawn while
            // the window is already visible. Timing each phase separately is
            // what makes that visible.
            boot_trace::mark_rust("setup.enter");
            {
                let _p = boot_trace::Phase::new("setup.build_main_window");
                build_main_window(app)?;
            }
            {
                let _p = boot_trace::Phase::new("setup.build_tray");
                build_tray(app)?;
            }
            {
                let _p = boot_trace::Phase::new("setup.ensure_daemon_installed");
                ensure_daemon_installed(app)?;
            }
            {
                // TACO_HOME holds session transcripts, subagent results, and
                // logs — files the UI previews by absolute path, outside any
                // workspace root. Granting it here rather than from the
                // frontend keeps the path resolution (TACO_HOME override,
                // `~/.taco` fallback) in one place.
                let _p = boot_trace::Phase::new("setup.allow_taco_home_fs");
                if let Ok(taco_home) = resolve_taco_home(app.handle()) {
                    if let Err(e) = app.fs_scope().allow_directory(&taco_home, true) {
                        eprintln!("taco-desktop: failed to grant fs scope for TACO_HOME: {e}");
                    }
                    // Attachment thumbnails render through the asset protocol.
                    // Its configured `**` scope never reaches a dotted path
                    // like `~/.taco` on Unix, so grant that tree explicitly
                    // instead of widening the config scope to every path.
                    if let Err(e) = app.asset_protocol_scope().allow_directory(&taco_home, true) {
                        eprintln!("taco-desktop: failed to grant asset scope for TACO_HOME: {e}");
                    }
                }
            }
            {
                // Reap BEFORE the prewarm dispatch, not in the spawn path
                // it shares with the UI. A stale daemon's SIGTERM grace
                // (≤3s) plus the unlink race used to land on the critical
                // path of the first workspace_ensure; doing it here lets the
                // grace overlap with build_main_window + webview load
                // (≈600ms each), which is what the UI is doing anyway.
                let _p = boot_trace::Phase::new("setup.preemptive_reap");
                if let Ok(runtime_dir) = resolve_taco_runtime_dir(app.handle()) {
                    reap_at(&runtime_dir, app.handle(), false);
                }
            }
            {
                let _p = boot_trace::Phase::new("setup.prewarm_daemon_dispatch");
                prewarm_daemon(app.handle());
            }
            boot_trace::mark_rust("setup.done");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sidecar_lifecycle::workspace_ensure,
            sidecar_lifecycle::workspace_send,
            sidecar_lifecycle::workspace_dispose_all,
            sidecar_lifecycle::restart_desktop,
            desktop_commands::set_fs_scope,
            desktop_commands::allow_fs_file,
            desktop_commands::desktop_config_read,
            desktop_commands::desktop_config_write,
            desktop_commands::default_workspace_dir,
            desktop_commands::paths_are_dirs,
            desktop_commands::boot_mark,
            crate::upgrade_commands::upgrade_marker_present,
            crate::upgrade_commands::upgrade_apply,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        // Tauri sets the dev dock icon from icon.icns during this same event;
        // overriding here lands after it.
        #[cfg(all(target_os = "macos", debug_assertions))]
        tauri::RunEvent::Ready => apply_dev_dock_icon(),
        tauri::RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            api.prevent_exit();
            if EXIT_GATE.swap(true, Ordering::SeqCst) {
                return;
            }
            let h = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                finish_desktop_exit(&h.state::<AppState>(), shutdown_sidecar(&h, false), || {
                    h.exit(0);
                })
                .await;
            });
        }
        // macOS: the close gesture hides the window instead of destroying it
        // (tray-resident), so the process stays alive and the dock icon keeps
        // its "running" dot. Clicking that icon with no visible windows fires
        // Reopen — with no handler the window stays hidden and the app looks
        // unrecoverable. Bring the hidden window back.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            focus_main(app_handle);
        }
        _ => {}
    });
}
