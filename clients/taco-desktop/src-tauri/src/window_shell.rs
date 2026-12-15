//! Main window construction, system tray, and macOS dev dock icon.

use std::sync::atomic::Ordering;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder};
use tauri::Manager;

use crate::sidecar_lifecycle::EXIT_GATE;

/// Give `tauri dev` the same rounded dock icon the installed app gets.
/// The bundled icon.icns is full-bleed with opaque corners; macOS 26 shrinks
/// icons with transparent margins inside a gray tray, and applies its own
/// squircle mask to whatever the bundle ships. In dev there is no bundle, so
/// Tauri passes icon.icns unmasked and the art reads as a hard-edged square.
/// icon-dev-dock.png is that same art pre-masked with the system squircle.
/// Tauri sets the dev dock icon on RunEvent::Ready, so this has to run
/// after that or it gets overwritten. Release builds never reach here.
#[cfg(all(target_os = "macos", debug_assertions))]
pub(crate) fn apply_dev_dock_icon() {
    use objc2::{AllocAnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSData;

    let png = include_bytes!("../icons/icon-dev-dock.png");
    // Ready is delivered on the main thread, which is what NSApplication requires.
    let Some(mtm) = MainThreadMarker::new() else {
        eprintln!("taco-desktop: dev dock icon skipped — not on main thread");
        return;
    };
    let data = NSData::with_bytes(png);
    let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else {
        eprintln!("taco-desktop: dev dock icon decode failed");
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    unsafe { app.setApplicationIconImage(Some(&image)) };
}

/// Build the main webview window.
///
/// tauri.conf.json can't branch by platform, so `windows` is empty there and
/// we create the window here. Per platform:
///
/// - **macOS**: `TitleBarStyle::Overlay` + `hidden_title` — the OS draws
///   native rounded corners and native traffic lights. The custom
///   WindowControls React component is hidden on macOS (see App.tsx).
/// - **Windows / Linux**: `decorations:false` frameless, sharp corners, and
///   the React WindowControls supplies min/max/close buttons at the top-right.
pub(crate) fn build_main_window(app: &tauri::App) -> Result<(), tauri::Error> {
    let is_dev = tauri::is_dev();
    let title = if is_dev { "Taco · Dev" } else { "Taco" };
    let builder = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
        .title(title)
        .theme(Some(tauri::Theme::Dark))
        .inner_size(1200.0, 800.0)
        .min_inner_size(800.0, 600.0)
        .resizable(true);

    // Empirically calibrated for `--topbar-h: 54px` (`center = 27px`): `tao`'s
    // `inset_traffic_lights` places button centers at `y - 2px`, so `y = 29.0`
    // aligns them on `27px`. At `x = 16.0`, the green button right edge sits
    // around `75px`, leaving `13px` before the `88px` hairline divider.
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 29.0));

    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(false);

    let window = builder.build()?;
    if is_dev {
        let executable = std::env::current_exe().unwrap_or_default();
        eprintln!(
            "taco-dev: pid={} executable={} dev_url={}",
            std::process::id(),
            executable.display(),
            app.config()
                .build
                .dev_url
                .as_ref()
                .map_or("none", |url| url.as_str())
        );
    }

    // Close button (or OS close gesture) hides instead of quitting. The
    // OS quit path goes through `RunEvent::ExitRequested` which uses
    // `shutdown_sidecar` for a graceful EOF flush; this handler is
    // strictly the "minimize to dock / tray" gesture. Cloning the handle
    // here is required because the closure must outlive the `app`
    // borrow used to build the window.
    let app_for_close = app.handle().clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if let Some(w) = app_for_close.get_webview_window("main") {
                let _ = w.hide();
            }
        }
    });

    Ok(())
}

/// Build the system tray icon with a right-click menu. macOS surfaces
/// it in the menu-bar extras; Windows / Linux pin it to the notification
/// area. Left-click focuses the existing main window (no fresh window —
/// the app is single-instance via the plugin registered in `run`).
pub(crate) fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "tray.show", "Show Taco", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray.quit", "Quit Taco", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    // macOS menu-bar extras are monochrome: a template image lets the system
    // tint it for light/dark bars and the selected-highlight state.
    #[cfg(target_os = "macos")]
    let builder = TrayIconBuilder::with_id("taco-tray")
        .icon(tauri::include_image!("icons/tray-template.png"))
        .icon_as_template(true);
    #[cfg(not(target_os = "macos"))]
    let builder = TrayIconBuilder::with_id("taco-tray").icon(
        app.default_window_icon()
            .cloned()
            .ok_or_else(|| tauri::Error::AssetNotFound("default window icon".into()))?,
    );
    let _tray = builder
        .tooltip("Taco")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray.show" => focus_main(app),
            "tray.quit" if !EXIT_GATE.swap(true, Ordering::SeqCst) => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // Filter for left-click release: macOS / Windows both emit a
            // Down event on press, and we don't want to refocus twice
            // for a single click. `Up` corresponds to WM_LBUTTONUP on
            // Windows and mouseUp: on macOS.
            if let tauri::tray::TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

/// Unminimize + show + focus the main window. Used by both the
/// single-instance plugin's "second launch" callback and the tray
/// icon's left-click handler so they share one definition of "bring
/// the window back".
pub(crate) fn focus_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}
