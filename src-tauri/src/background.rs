use std::sync::atomic::{AtomicBool, Ordering};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub struct BackgroundMode(pub AtomicBool);

const TRAY_ID: &str = "spaglo-tray";

pub fn set_web_visible(app: &AppHandle, visible: bool) {
    #[cfg(windows)]
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.with_webview(move |webview| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows::core::Interface;

            let controller = webview.controller();
            let _ = controller.SetIsVisible(visible);
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                    let level = if visible {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    };
                    let _ = core19.SetMemoryUsageTargetLevel(level);
                }
            }
        });
    }
    #[cfg(not(windows))]
    let _ = (app, visible);
}

pub fn hide_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    set_web_visible(app, false);
}

pub fn show_main(app: &AppHandle) {
    set_web_visible(app, true);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn create_tray(app: &AppHandle) -> Result<(), String> {
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let err = |e: tauri::Error| e.to_string();

    let open = MenuItem::with_id(app, "open", "Открыть SpaGlo", true, None::<&str>).map_err(err)?;
    let toggle = MenuItem::with_id(app, "toggle", "Играть / пауза", true, None::<&str>).map_err(err)?;
    let prev = MenuItem::with_id(app, "prev", "Предыдущий", true, None::<&str>).map_err(err)?;
    let next = MenuItem::with_id(app, "next", "Следующий", true, None::<&str>).map_err(err)?;
    let separator = PredefinedMenuItem::separator(app).map_err(err)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>).map_err(err)?;
    let menu = Menu::with_items(app, &[&open, &toggle, &prev, &next, &separator, &quit]).map_err(err)?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("SpaGlo")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "quit" => app.exit(0),
            "toggle" => app.state::<crate::engine::EngineHandle>().send(crate::engine::Cmd::Toggle),
            "prev" => app.state::<crate::engine::EngineHandle>().send(crate::engine::Cmd::Prev),
            "next" => app.state::<crate::engine::EngineHandle>().send(crate::engine::Cmd::Next),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app).map(|_| ()).map_err(err)
}

#[tauri::command]
pub fn set_background_mode(app: AppHandle, enabled: bool) -> Result<(), String> {
    app.state::<BackgroundMode>().0.store(enabled, Ordering::Relaxed);
    if enabled {
        create_tray(&app)
    } else {
        app.remove_tray_by_id(TRAY_ID);
        Ok(())
    }
}
