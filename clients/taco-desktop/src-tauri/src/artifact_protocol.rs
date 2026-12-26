//! Custom `taco-artifact://` URI scheme protocol for rendering snapshotted HTML
//! artifacts (both single-file HTML and multi-file static directories) inside
//! sandboxed iframes.
//!
//! Why a dedicated protocol instead of `srcdoc` or `asset://`:
//! - `srcdoc` inherits the main window's CSP (`script-src` without `'unsafe-inline'`),
//!   breaking inline `<script>` / event handlers in production builds.
//! - `asset://` (`convertFileSrc`) percent-encodes `/` as `%2F`, breaking relative
//!   `./style.css` / `./index.js` URLs inside directory artifacts, and lacks CORS
//!   headers needed for `<script type="module">` under `sandbox="allow-scripts"`.
//!
//! Security model:
//! - URLs must match `/<64-hex-scope>/<64-hex-id>/<rel-path>` (no `..`, no symlinks).
//! - Files are served strictly from `<TACO_HOME>/artifacts/<scope>/<id>/content`.
//! - Every response carries an isolated artifact CSP blocking outbound network
//!   (`connect-src 'none'`) while allowing inline/relative JS & CSS.

use std::fs;
use std::path::{Component, Path, PathBuf};

use tauri::http::{header, Request, Response, StatusCode};
use tauri::UriSchemeContext;

// Note: inside `<iframe sandbox="allow-scripts">` (without `allow-same-origin`),
// the document has an opaque `null` origin, so CSP `'self'` matches NOTHING.
// Allow the `taco-artifact:` scheme explicitly so relative `./style.css`,
// `./index.js`, and assets within the artifact load while external hosts stay blocked.
const ARTIFACT_CSP: &str = "default-src taco-artifact: http://taco-artifact.localhost 'unsafe-inline' data: blob:; \
    script-src taco-artifact: http://taco-artifact.localhost 'unsafe-inline' 'unsafe-eval' blob:; \
    style-src taco-artifact: http://taco-artifact.localhost 'unsafe-inline'; \
    img-src taco-artifact: http://taco-artifact.localhost data: blob:; \
    font-src taco-artifact: http://taco-artifact.localhost data:; \
    media-src taco-artifact: http://taco-artifact.localhost data: blob:; \
    connect-src 'none'; \
    frame-ancestors 'self' tauri: http://tauri.localhost https://tauri.localhost http://localhost:1420";

fn is_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("wasm") => "application/wasm",
        Some("txt" | "md" | "csv") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn error_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Resolve `/<scope>/<id>/<relPath>` inside `<taco_home>/artifacts` into a
/// canonical file path and MIME type, enforcing strict containment.
pub(crate) fn resolve_artifact_file(
    taco_home: &Path,
    raw_path: &str,
) -> Result<(PathBuf, &'static str), StatusCode> {
    let decoded = percent_decode(raw_path).ok_or(StatusCode::BAD_REQUEST)?;
    let trimmed = decoded.trim_start_matches('/');
    let mut parts = trimmed.splitn(3, '/');
    let scope = parts.next().unwrap_or("");
    let artifact_id = parts.next().unwrap_or("");
    let rel = parts.next().unwrap_or("");

    if !is_hex_64(scope) || !is_hex_64(artifact_id) || rel.is_empty() || rel.contains('\0') {
        return Err(StatusCode::BAD_REQUEST);
    }

    let content_root = taco_home
        .join("artifacts")
        .join(scope)
        .join(artifact_id)
        .join("content");

    let meta = fs::symlink_metadata(&content_root).map_err(|_| StatusCode::NOT_FOUND)?;
    if meta.file_type().is_symlink() {
        return Err(StatusCode::FORBIDDEN);
    }

    if meta.is_file() {
        // Single-file artifact stored directly at `content` (no extension):
        // only serve its declared entry filename (no subdirectories).
        if rel.contains('/') || rel.contains('\\') || rel == "." || rel == ".." {
            return Err(StatusCode::NOT_FOUND);
        }
        let canonical = fs::canonicalize(&content_root).map_err(|_| StatusCode::NOT_FOUND)?;
        let mime = mime_for_path(Path::new(rel));
        return Ok((canonical, mime));
    }

    if !meta.is_dir() {
        return Err(StatusCode::NOT_FOUND);
    }

    let mut clean_rel = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => clean_rel.push(seg),
            _ => return Err(StatusCode::FORBIDDEN),
        }
    }
    if clean_rel.as_os_str().is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }

    let canonical_root = fs::canonicalize(&content_root).map_err(|_| StatusCode::NOT_FOUND)?;
    let candidate = canonical_root.join(&clean_rel);
    let canonical_file = fs::canonicalize(&candidate).map_err(|_| StatusCode::NOT_FOUND)?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err(StatusCode::FORBIDDEN);
    }
    let file_meta = fs::symlink_metadata(&candidate).map_err(|_| StatusCode::NOT_FOUND)?;
    if file_meta.file_type().is_symlink() || !file_meta.is_file() {
        return Err(StatusCode::NOT_FOUND);
    }

    let mime = mime_for_path(&canonical_file);
    Ok((canonical_file, mime))
}

pub(crate) fn handle(
    ctx: UriSchemeContext<'_, tauri::Wry>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let taco_home = match crate::paths::resolve_taco_home(ctx.app_handle()) {
        Ok(p) => p,
        Err(_) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, "TACO_HOME unavailable")
        }
    };

    let (file_path, mime) = match resolve_artifact_file(&taco_home, request.uri().path()) {
        Ok(v) => v,
        Err(status) => return error_response(status, "Artifact file not found"),
    };

    let bytes = match fs::read(&file_path) {
        Ok(b) => b,
        Err(_) => return error_response(StatusCode::NOT_FOUND, "Artifact file unreadable"),
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CONTENT_SECURITY_POLICY, ARTIFACT_CSP)
        .header(header::CACHE_CONTROL, "no-store")
        .body(bytes)
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "Response error"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_directory_and_single_file_artifacts_and_blocks_traversal() {
        let tmp = std::env::temp_dir().join(format!("taco-artifact-proto-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let scope = "a".repeat(64);
        let dir_id = "b".repeat(64);
        let file_id = "c".repeat(64);

        let dir_content = tmp
            .join("artifacts")
            .join(&scope)
            .join(&dir_id)
            .join("content");
        fs::create_dir_all(&dir_content).unwrap();
        fs::write(dir_content.join("index.html"), "<h1>ok</h1>").unwrap();
        fs::write(dir_content.join("index.js"), "console.log(1);").unwrap();
        fs::write(dir_content.join("style.css"), "body{}").unwrap();

        let file_parent = tmp.join("artifacts").join(&scope).join(&file_id);
        fs::create_dir_all(&file_parent).unwrap();
        fs::write(file_parent.join("content"), "<h1>single</h1>").unwrap();

        let (_, html_mime) =
            resolve_artifact_file(&tmp, &format!("/{scope}/{dir_id}/index.html")).unwrap();
        assert_eq!(html_mime, "text/html; charset=utf-8");

        let (_, js_mime) =
            resolve_artifact_file(&tmp, &format!("/{scope}/{dir_id}/index.js")).unwrap();
        assert_eq!(js_mime, "text/javascript; charset=utf-8");

        let (_, css_mime) =
            resolve_artifact_file(&tmp, &format!("/{scope}/{dir_id}/style.css")).unwrap();
        assert_eq!(css_mime, "text/css; charset=utf-8");

        let (_, single_mime) =
            resolve_artifact_file(&tmp, &format!("/{scope}/{file_id}/report.html")).unwrap();
        assert_eq!(single_mime, "text/html; charset=utf-8");

        assert_eq!(
            resolve_artifact_file(&tmp, &format!("/{scope}/{dir_id}/../record.json")),
            Err(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            resolve_artifact_file(&tmp, "/not-hex/id/index.html"),
            Err(StatusCode::BAD_REQUEST)
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
