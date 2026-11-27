mod background;
mod cover;
mod engine;
mod equalizer;
mod tracks;
mod usage;
mod wallpaper;

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{AppHandle, Manager, State, WebviewWindow};

struct WindowMaterial(Mutex<&'static str>);

#[tauri::command]
fn window_material(state: State<'_, WindowMaterial>) -> &'static str {
    let material = match state.0.lock() {
        Ok(current) => *current,
        Err(_) => "none",
    };
    material
}

#[tauri::command(async)]
fn restore_access(app: AppHandle, paths: Vec<String>) -> Vec<String> {
    let scope = app.asset_protocol_scope();
    let mut unavailable = Vec::new();

    for raw in paths {
        let path = Path::new(&raw);
        let allowed = if path.is_dir() {
            scope.allow_directory(path, true).is_ok()
        } else if path.is_file() && tracks::is_audio_file(path) {
            scope.allow_file(path).is_ok()
        } else {
            false
        };

        if !allowed {
            unavailable.push(raw);
        }
    }

    unavailable
}

#[cfg(target_os = "windows")]
fn apply_material(window: &WebviewWindow) -> &'static str {
    use window_vibrancy::{apply_acrylic, apply_mica};

    if apply_mica(window, Some(true)).is_ok() {
        return "mica";
    }
    if apply_acrylic(window, Some((5, 6, 15, 160))).is_ok() {
        return "acrylic";
    }
    "none"
}

#[cfg(not(target_os = "windows"))]
fn apply_material(_window: &WebviewWindow) -> &'static str {
    "none"
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            background::show_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(WindowMaterial(Mutex::new("none")))
        .manage(background::BackgroundMode(AtomicBool::new(false)))
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::Focused(true) = event {
                background::set_web_visible(window.app_handle(), true);
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if app.state::<background::BackgroundMode>().0.load(Ordering::Relaxed) {
                    api.prevent_close();
                    background::hide_main(app);
                } else {
                    app.exit(0);
                }
            }
        })
        .setup(|app| {
            app.manage(engine::spawn(app.handle().clone()));
            if let Some(window) = app.get_webview_window("main") {
                let material = apply_material(&window);
                if let Ok(mut current) = app.state::<WindowMaterial>().0.lock() {
                    *current = material;
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            tracks::scan_paths,
            cover::get_cover,
            restore_access,
            window_material,
            background::set_background_mode,
            engine::player_send,
            engine::player_snapshot,
            usage::resource_usage,
            wallpaper::wallpaper_set_autopause,
            wallpaper::wallpaper_scan_folder,
            wallpaper::wallpaper_allow,
            wallpaper::wallpaper_start,
            wallpaper::wallpaper_stop
        ])
        .run(tauri::generate_context!())
        .expect("не удалось запустить SpaGlo");
}
