use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LABEL: &str = "wallpaper";
const VIDEO_EXTENSIONS: [&str; 4] = ["mp4", "m4v", "mov", "webm"];

fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 2);
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn allow_video(app: &AppHandle, raw: &str) -> Result<(), String> {
    let path = Path::new(raw);
    if !path.is_file() {
        return Err("Видео не найдено: возможно, файл переместили или удалили".to_string());
    }
    let supported = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| VIDEO_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false);
    if !supported {
        return Err("Формат не поддерживается. Подходят mp4, m4v, mov и webm".to_string());
    }
    app.asset_protocol_scope()
        .allow_file(path)
        .map_err(|err| format!("Не удалось открыть доступ к видео: {err}"))
}

#[tauri::command(async)]
pub fn wallpaper_scan_folder(path: String) -> Result<Vec<String>, String> {
    const LIMIT: usize = 1000;
    let root = Path::new(&path);
    if !root.is_dir() {
        return Err("Папка не найдена: возможно, её переместили или удалили".to_string());
    }

    let mut found: Vec<String> = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_symlink() {
                continue;
            }
            let entry_path = entry.path();
            if kind.is_dir() {
                stack.push(entry_path);
            } else if is_video(&entry_path) {
                if let Some(text) = entry_path.to_str() {
                    found.push(text.to_string());
                }
            }
            if found.len() >= LIMIT {
                break;
            }
        }
    }
    found.sort_by_key(|item| item.to_lowercase());
    Ok(found)
}

fn is_video(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| VIDEO_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

#[tauri::command(async)]
pub fn wallpaper_allow(app: AppHandle, paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|path| allow_video(&app, path).is_err())
        .collect()
}

static AUTOPAUSE: AtomicBool = AtomicBool::new(true);
static WATCHER: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn wallpaper_set_autopause(enabled: bool) {
    AUTOPAUSE.store(enabled, Ordering::Relaxed);
}

fn start_watcher(app: AppHandle) {
    if WATCHER.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let mut paused = false;
        loop {
            std::thread::sleep(Duration::from_millis(1000));
            let Some(window) = app.get_webview_window(LABEL) else {
                break;
            };
            let want = AUTOPAUSE.load(Ordering::Relaxed) && desktop_covered();
            if want != paused {
                paused = want;
                let _ = window.eval(format!("window.setWallpaperPaused({want});"));
            }
        }
        WATCHER.store(false, Ordering::SeqCst);
    });
}

#[cfg(not(windows))]
fn desktop_covered() -> bool {
    false
}

#[cfg(windows)]
fn desktop_covered() -> bool {
    use std::mem::{size_of, zeroed};

    use windows_sys::Win32::Foundation::{POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
        MONITOR_DEFAULTTOPRIMARY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetForegroundWindow, GetWindowRect, IsIconic, IsWindowVisible,
    };

    unsafe {
        let window = GetForegroundWindow();
        if window.is_null() || IsIconic(window) != 0 || IsWindowVisible(window) == 0 {
            return false;
        }

        let mut name = [0u16; 64];
        let length = GetClassNameW(window, name.as_mut_ptr(), name.len() as i32);
        let class = String::from_utf16_lossy(&name[..length.max(0) as usize]);
        let shell = [
            "Progman",
            "WorkerW",
            "Shell_TrayWnd",
            "Shell_SecondaryTrayWnd",
            "NotifyIconOverflowWindow",
        ];
        if shell.contains(&class.as_str()) {
            return false;
        }

        let monitor = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST);
        let primary = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        if monitor != primary {
            return false;
        }

        let mut info: MONITORINFO = zeroed();
        info.cbSize = size_of::<MONITORINFO>() as u32;
        let mut rect: RECT = zeroed();
        if GetMonitorInfoW(monitor, &mut info) == 0 || GetWindowRect(window, &mut rect) == 0 {
            return false;
        }

        let work = info.rcWork;
        const TOLERANCE: i32 = 8;
        rect.left <= work.left + TOLERANCE
            && rect.top <= work.top + TOLERANCE
            && rect.right >= work.right - TOLERANCE
            && rect.bottom >= work.bottom - TOLERANCE
    }
}

#[tauri::command]
pub async fn wallpaper_start(app: AppHandle, path: String) -> Result<(), String> {
    allow_video(&app, &path)?;

    if let Some(window) = app.get_webview_window(LABEL) {
        let source = serde_json::to_string(&path).map_err(|err| err.to_string())?;
        return window
            .eval(format!("window.setWallpaperSource({source});"))
            .map_err(|err| format!("Не удалось сменить видео: {err}"));
    }

    let url = format!("wallpaper.html?path={}", percent_encode(&path));
    let mut builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App(url.into()))
        .title("SpaGlo - видеообои")
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .shadow(false)
        .visible(false);

    #[cfg(windows)]
    {
        let args = app
            .config()
            .app
            .windows
            .first()
            .and_then(|window| window.additional_browser_args.clone());
        if let Some(args) = args {
            builder = builder.additional_browser_args(&args);
        }
    }

    let window = builder
        .build()
        .map_err(|err| format!("Не удалось создать окно обоев: {err}"))?;

    if let Err(err) = attach_to_desktop(&window) {
        let _ = window.destroy();
        return Err(err);
    }
    trim_memory(&window);
    start_watcher(app.clone());
    Ok(())
}

#[tauri::command]
pub async fn wallpaper_stop(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        window
            .destroy()
            .map_err(|err| format!("Не удалось закрыть окно обоев: {err}"))?;
    }
    Ok(())
}

#[cfg(windows)]
fn trim_memory(window: &WebviewWindow) {
    let _ = window.with_webview(|webview| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        };
        use windows::core::Interface;

        if let Ok(core) = webview.controller().CoreWebView2() {
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let _ = core19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
        }
    });
}

#[cfg(not(windows))]
fn trim_memory(_window: &WebviewWindow) {}

#[cfg(not(windows))]
fn attach_to_desktop(_window: &WebviewWindow) -> Result<(), String> {
    Err("Видеообои работают только в Windows".to_string())
}

#[cfg(windows)]
fn attach_to_desktop(window: &WebviewWindow) -> Result<(), String> {
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{HWND, LPARAM, POINT};
    use windows_sys::Win32::Graphics::Gdi::ScreenToClient;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, FindWindowExW, FindWindowW, GetWindowLongPtrW, SendMessageTimeoutW,
        SetParent, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, SMTO_NORMAL, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_SHOWWINDOW, WS_CAPTION, WS_CHILD, WS_POPUP, WS_SYSMENU,
        WS_THICKFRAME, WS_VISIBLE,
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe extern "system" fn find_worker(top: HWND, lparam: LPARAM) -> i32 {
        let defview = wide("SHELLDLL_DefView");
        if !FindWindowExW(top, null_mut(), defview.as_ptr(), null()).is_null() {
            let class = wide("WorkerW");
            let next = FindWindowExW(null_mut(), top, class.as_ptr(), null());
            if !next.is_null() {
                *(lparam as *mut HWND) = next;
            }
        }
        1
    }

    let hwnd = window.hwnd().map_err(|err| err.to_string())?.0 as HWND;
    let monitor = window
        .primary_monitor()
        .map_err(|err| err.to_string())?
        .ok_or_else(|| "Не удалось определить основной монитор".to_string())?;

    unsafe {
        let progman_class = wide("Progman");
        let progman = FindWindowW(progman_class.as_ptr(), null());
        if progman.is_null() {
            return Err("Не найден рабочий стол Windows".to_string());
        }

        let mut result = 0usize;
        SendMessageTimeoutW(progman, 0x052C, 0xD, 0x1, SMTO_NORMAL, 1000, &mut result);

        let mut worker: HWND = null_mut();
        EnumWindows(Some(find_worker), &mut worker as *mut HWND as LPARAM);

        let (parent, insert_after) = if !worker.is_null() {
            (worker, null_mut())
        } else {
            let defview = wide("SHELLDLL_DefView");
            let icons = FindWindowExW(progman, null_mut(), defview.as_ptr(), null());
            (progman, icons)
        };

        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let remove = (WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU) as isize;
        let add = (WS_CHILD | WS_VISIBLE) as isize;
        SetWindowLongPtrW(hwnd, GWL_STYLE, (style & !remove) | add);

        if SetParent(hwnd, parent).is_null() {
            return Err("Не удалось прикрепить окно к рабочему столу".to_string());
        }

        let mut origin = POINT {
            x: monitor.position().x,
            y: monitor.position().y,
        };
        ScreenToClient(parent, &mut origin);

        SetWindowPos(
            hwnd,
            insert_after,
            origin.x,
            origin.y,
            monitor.size().width as i32,
            monitor.size().height as i32,
            SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
        );
    }
    Ok(())
}
