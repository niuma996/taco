//! Desktop config, filesystem scope, and boot-trace Tauri invoke commands.

use tauri::AppHandle;
use tauri_plugin_fs::FsExt;

use crate::boot_trace;
use crate::paths::{normalize_cwd, resolve_taco_home};

/// Absolute path of the default workspace, with the directory guaranteed to exist.
///
/// Previously hardcoded to `/tmp/taco-demo`, but macOS periodically cleans `/tmp` and that
/// path was never created — a fresh install pointed at a non-existent directory. The sidecar
/// uses it as the stdio MCP server's default cwd, so spawn would fail with "command ENOENT"
/// and the error pointed nowhere useful. Putting it under TACO_HOME and mkdir'ing here fixes
/// both problems at once.
#[tauri::command]
pub(crate) async fn default_workspace_dir(app: AppHandle) -> Result<String, String> {
    let dir = resolve_taco_home(&app)?.join("workspace");
    if !dir.exists() {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create default workspace dir: {e}"))?;
    }
    Ok(dir.to_string_lossy().into_owned())
}

/// Batch-check whether each path is an existing directory, returning results in input order.
///
/// The frontend uses this to prune stale workspace entries (moved / deleted dirs, `/tmp`
/// cleanups). Done in Rust rather than the frontend fs plugin because the checked paths
/// are outside the fs scope — the plugin would reject them, and we only read metadata.
///
/// macOS TCC: when permission is undecided, stat under `~/Documents` returns EPERM rather
/// than success — `is_dir()` would treat that as "directory does not exist" and prune a
/// real workspace. PermissionDenied is therefore treated as "exists": keeping one stale
/// entry is better than dropping a workspace whose TCC prompt hasn't been answered yet.
#[tauri::command]
pub(crate) async fn paths_are_dirs(paths: Vec<String>) -> Result<Vec<bool>, String> {
    Ok(paths
        .into_iter()
        .map(|p| {
            match std::fs::metadata(&p) {
                Ok(m) => m.is_dir(),
                // PermissionDenied covers EACCES (unix) and ERROR_ACCESS_DENIED
                // (windows) — both mean "there but not yours to see".
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => true,
                Err(_) => false,
            }
        })
        .collect())
}

#[derive(Default, Debug, PartialEq, Eq)]
pub(crate) struct DesktopConfig {
    pub(crate) debug_mode: bool,
    pub(crate) llm_dump_to_file: bool,
    #[cfg(unix)]
    pub(crate) active_workspace: Option<String>,
}

/// Parse `~/.taco/desktop.json` tolerantly: each field is extracted
/// independently so one malformed sibling (e.g. `workspaces: []`) cannot
/// reset unrelated flags like `debugMode` or `llmDumpToFile`.
fn parse_desktop_config(raw: &str) -> DesktopConfig {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return DesktopConfig::default();
    };
    DesktopConfig {
        debug_mode: val
            .get("debugMode")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        llm_dump_to_file: val
            .get("llmDumpToFile")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        #[cfg(unix)]
        active_workspace: val
            .get("workspaces")
            .and_then(|w| w.get("active"))
            .and_then(|a| a.as_str())
            .map(str::to_owned),
    }
}

/// Read `~/.taco/desktop.json` with safe defaults on any failure path.
pub(crate) fn read_desktop_config(app: &tauri::AppHandle) -> DesktopConfig {
    let Ok(home) = resolve_taco_home(app) else {
        return DesktopConfig::default();
    };
    let Ok(raw) = std::fs::read_to_string(home.join("desktop.json")) else {
        return DesktopConfig::default();
    };
    parse_desktop_config(&raw)
}

#[tauri::command]
pub(crate) async fn desktop_config_read(app: AppHandle) -> Result<String, String> {
    let path = resolve_taco_home(&app)?.join("desktop.json");
    match tokio::fs::read_to_string(&path).await {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("{}".to_string()),
        Err(e) => Err(format!("failed to read desktop.json: {e}")),
    }
}

#[tauri::command]
pub(crate) async fn desktop_config_write(app: AppHandle, contents: String) -> Result<(), String> {
    let dir = resolve_taco_home(&app)?;
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        use std::io::Write;

        let path = dir.join("desktop.json");
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)
            .map_err(|e| format!("failed to write desktop.json: {e}"))?;
        tmp.write_all(contents.as_bytes())
            .and_then(|()| tmp.flush())
            .map_err(|e| format!("failed to write desktop.json: {e}"))?;
        tmp.persist(&path)
            .map_err(|e| format!("failed to write desktop.json: {}", e.error))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("failed to write desktop.json: {e}"))?
}

/// Frontend → boot trace bridge. The webview's own console never reaches disk,
/// so the UI's boot phases would otherwise be invisible in post-hoc diagnosis
/// while the Rust phases are fully traced. Routing them into the same file puts
/// both sides on one timeline with one clock.
///
/// Offsets are stamped Rust-side on arrival rather than passed in by the
/// caller, so UI marks share the process-start origin with the Rust marks
/// instead of being measured against a separate JS epoch. That does fold IPC
/// latency into each UI mark, which is the right trade here: we care about
/// which phase is slow, and an inflated-by-milliseconds offset cannot disguise
/// a multi-second stall.
#[tauri::command]
pub(crate) fn boot_mark(label: String, detail: Option<String>) {
    boot_trace::mark("ui", &label, detail.as_deref().unwrap_or(""));
}

/// Grant the FS plugin access to `path` and all its subdirectories.
/// Note: scope accumulates per call — paths are never revoked by tauri-plugin-fs 2.x.
#[tauri::command]
pub(crate) async fn set_fs_scope(app: AppHandle, path: String) -> Result<(), String> {
    let normalized = normalize_cwd(&path);
    let scope = app.fs_scope();
    scope
        .allow_directory(&normalized, true)
        .map_err(|e| format!("allow_directory failed: {e}"))?;
    Ok(())
}

/// Grant the FS plugin access to a single file, for a user-initiated retry
/// after a preview was refused by the scope. File-granular on purpose: a
/// blocked preview only needs the one file, so this never widens access to
/// the directory around it the way `set_fs_scope` does.
///
/// The user's click IS the authorization, so there is no separate prompt —
/// which also means the caller must only reach this from an explicit action,
/// never from an automatic retry.
#[tauri::command]
pub(crate) async fn allow_fs_file(app: AppHandle, path: String) -> Result<(), String> {
    let normalized = normalize_cwd(&path);
    app.fs_scope()
        .allow_file(&normalized)
        .map_err(|e| format!("allow_file failed: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{parse_desktop_config, DesktopConfig};

    #[test]
    fn parse_desktop_config_isolates_malformed_sibling_fields() {
        let cfg =
            parse_desktop_config(r#"{"debugMode":true,"llmDumpToFile":"nope","workspaces":[]}"#);
        assert!(cfg.debug_mode);
        assert!(!cfg.llm_dump_to_file);
        #[cfg(unix)]
        assert_eq!(cfg.active_workspace, None);

        let valid = parse_desktop_config(
            r#"{"debugMode":false,"llmDumpToFile":true,"workspaces":{"active":"/tmp/ws"}}"#,
        );
        assert!(!valid.debug_mode);
        assert!(valid.llm_dump_to_file);
        #[cfg(unix)]
        assert_eq!(valid.active_workspace.as_deref(), Some("/tmp/ws"));

        assert_eq!(parse_desktop_config("{broken"), DesktopConfig::default());
    }
}
