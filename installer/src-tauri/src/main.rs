#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use flate2::read::GzDecoder;
use serde::Deserialize;
use serde_json::json;
use tauri::{AppHandle, Emitter};

const PAYLOAD: &[u8] = include_bytes!("../payload/SpaGlo.exe.gz");
const NO_WINDOW: u32 = 0x0800_0000;
const VERSION: &str = env!("CARGO_PKG_VERSION");

static UNINSTALLED: AtomicBool = AtomicBool::new(false);

#[derive(Deserialize)]
struct InstallOptions {
    desktop: bool,
}

fn sandbox() -> Option<PathBuf> {
    std::env::var_os("SPAGLO_SANDBOX").map(PathBuf::from)
}

fn env_path(name: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(name).unwrap_or_default())
}

fn install_dir() -> PathBuf {
    match sandbox() {
        Some(root) => root.join("app"),
        None => env_path("LOCALAPPDATA").join("Programs").join("SpaGlo"),
    }
}

fn start_menu_link() -> PathBuf {
    match sandbox() {
        Some(root) => root.join("startmenu").join("SpaGlo.lnk"),
        None => env_path("APPDATA")
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("SpaGlo.lnk"),
    }
}

fn run_hidden(program: &str, args: &[&str]) -> Result<String, String> {
    let output = Command::new(program)
        .args(args)
        .creation_flags(NO_WINDOW)
        .output()
        .map_err(|err| format!("{program}: {err}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(format!(
            "{program}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

fn powershell(script: &str) -> Result<String, String> {
    run_hidden(
        "powershell.exe",
        &["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    )
}

fn desktop_link() -> PathBuf {
    if let Some(root) = sandbox() {
        return root.join("desktop").join("SpaGlo.lnk");
    }
    let folder = powershell("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;[Environment]::GetFolderPath('Desktop')")
        .ok()
        .map(|value| value.trim_matches('﻿').trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| env_path("USERPROFILE").join("Desktop"));
    folder.join("SpaGlo.lnk")
}

fn registry_key() -> String {
    if sandbox().is_some() {
        "HKCU\\Software\\SpaGloSetupTest".to_string()
    } else {
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SpaGlo".to_string()
    }
}

fn quote(value: &Path) -> String {
    value.to_string_lossy().replace('\'', "''")
}

fn make_shortcut(link: &Path, target: &Path, folder: &Path) -> Result<(), String> {
    if let Some(parent) = link.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let script = format!(
        "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{}');$s.TargetPath='{}';$s.WorkingDirectory='{}';$s.IconLocation='{},0';$s.Save()",
        quote(link),
        quote(target),
        quote(folder),
        quote(target)
    );
    powershell(&script).map(|_| ())
}

fn progress(app: &AppHandle, pct: u32, text: &str) {
    let _ = app.emit("progress", json!({ "pct": pct, "text": text }));
}

fn stop_running() {
    let _ = run_hidden("taskkill.exe", &["/F", "/IM", "SpaGlo.exe"]);
    std::thread::sleep(Duration::from_millis(700));
}

fn extract(app: &AppHandle, target: &Path) -> Result<(), String> {
    let total = if PAYLOAD.len() > 4 {
        let tail = &PAYLOAD[PAYLOAD.len() - 4..];
        u32::from_le_bytes([tail[0], tail[1], tail[2], tail[3]]) as u64
    } else {
        0
    }
    .max(1);

    let part = target.with_extension("part");
    let mut decoder = GzDecoder::new(PAYLOAD);
    let mut file = fs::File::create(&part).map_err(|err| format!("Не удалось создать файл: {err}"))?;
    let mut buffer = vec![0u8; 256 * 1024];
    let mut written: u64 = 0;
    let mut last = 0u32;
    loop {
        let read = decoder.read(&mut buffer).map_err(|err| format!("Ошибка распаковки: {err}"))?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read]).map_err(|err| format!("Не удалось записать файл: {err}"))?;
        written += read as u64;
        let pct = 10 + ((written * 70) / total).min(70) as u32;
        if pct >= last + 2 {
            last = pct;
            progress(app, pct, "Копирую файлы");
        }
    }
    file.flush().map_err(|err| err.to_string())?;
    drop(file);
    if target.exists() {
        fs::remove_file(target).map_err(|err| format!("Не удалось заменить старый файл: {err}"))?;
    }
    fs::rename(&part, target).map_err(|err| err.to_string())
}

fn write_registry(dir: &Path) -> Result<(), String> {
    let key = registry_key();
    let exe = dir.join("SpaGlo.exe");
    let uninstall = dir.join("Uninstall.exe");
    let uninstall_command = format!("\"{}\" --uninstall", uninstall.display());
    let values: Vec<(&str, &str, String)> = vec![
        ("DisplayName", "REG_SZ", "SpaGlo".to_string()),
        ("DisplayVersion", "REG_SZ", VERSION.to_string()),
        ("Publisher", "REG_SZ", "SpaGlo".to_string()),
        ("InstallLocation", "REG_SZ", dir.display().to_string()),
        ("DisplayIcon", "REG_SZ", exe.display().to_string()),
        ("UninstallString", "REG_SZ", uninstall_command),
        ("NoModify", "REG_DWORD", "1".to_string()),
        ("NoRepair", "REG_DWORD", "1".to_string()),
        ("EstimatedSize", "REG_DWORD", "17000".to_string()),
    ];
    for (name, kind, value) in values {
        run_hidden("reg.exe", &["add", &key, "/v", name, "/t", kind, "/d", &value, "/f"])?;
    }
    Ok(())
}

fn do_install(app: AppHandle, options: InstallOptions) -> Result<(), String> {
    progress(&app, 2, "Закрываю SpaGlo");
    stop_running();

    let dir = install_dir();
    fs::create_dir_all(&dir).map_err(|err| format!("Не удалось создать папку: {err}"))?;
    progress(&app, 10, "Копирую файлы");
    let exe = dir.join("SpaGlo.exe");
    extract(&app, &exe)?;

    progress(&app, 84, "Готовлю удаление");
    let me = std::env::current_exe().map_err(|err| err.to_string())?;
    let uninstaller = dir.join("Uninstall.exe");
    if me != uninstaller {
        fs::copy(&me, &uninstaller).map_err(|err| format!("Не удалось сохранить деинсталлятор: {err}"))?;
    }

    progress(&app, 90, "Создаю ярлыки");
    make_shortcut(&start_menu_link(), &exe, &dir)?;
    if options.desktop {
        let _ = make_shortcut(&desktop_link(), &exe, &dir);
    }

    progress(&app, 96, "Записываю в систему");
    write_registry(&dir)?;
    progress(&app, 100, "Готово");
    Ok(())
}

fn remove_if_exists(path: &Path) {
    if path.is_dir() {
        let _ = fs::remove_dir_all(path);
    } else if path.exists() {
        let _ = fs::remove_file(path);
    }
}

fn do_uninstall(app: AppHandle, purge: bool) -> Result<(), String> {
    progress(&app, 5, "Закрываю SpaGlo");
    stop_running();

    let dir = install_dir();
    progress(&app, 30, "Удаляю ярлыки");
    remove_if_exists(&start_menu_link());
    remove_if_exists(&desktop_link());

    progress(&app, 55, "Удаляю файлы");
    remove_if_exists(&dir.join("SpaGlo.exe"));

    if purge && sandbox().is_none() {
        progress(&app, 70, "Удаляю данные");
        remove_if_exists(&env_path("APPDATA").join("com.spaglo.app"));
        remove_if_exists(&env_path("LOCALAPPDATA").join("com.spaglo.app"));
    }

    progress(&app, 85, "Чищу реестр");
    let _ = run_hidden("reg.exe", &["delete", &registry_key(), "/f"]);

    UNINSTALLED.store(true, Ordering::SeqCst);
    progress(&app, 100, "Готово");
    Ok(())
}

#[tauri::command]
fn mode() -> String {
    let uninstall = std::env::args().any(|arg| arg == "--uninstall")
        || std::env::current_exe()
            .ok()
            .and_then(|path| path.file_name().map(|name| name.to_string_lossy().to_lowercase()))
            .is_some_and(|name| name == "uninstall.exe");
    if uninstall { "uninstall" } else { "install" }.to_string()
}

#[tauri::command]
fn info() -> serde_json::Value {
    json!({ "dir": install_dir().display().to_string(), "version": VERSION, "sandbox": sandbox().is_some() })
}

#[tauri::command]
async fn install(app: AppHandle, options: InstallOptions) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || do_install(app, options))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn uninstall(app: AppHandle, purge: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || do_uninstall(app, purge))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
fn launch() -> Result<(), String> {
    if sandbox().is_some() {
        return Ok(());
    }
    let dir = install_dir();
    Command::new(dir.join("SpaGlo.exe"))
        .current_dir(&dir)
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("Не удалось запустить: {err}"))
}

fn schedule_self_delete() {
    let dir = install_dir();
    let exe = dir.join("Uninstall.exe");
    let script = format!(
        "Start-Sleep -Seconds 2; for ($i = 0; $i -lt 30; $i++) {{ try {{ Remove-Item -LiteralPath '{}' -Force -ErrorAction Stop; break }} catch {{ Start-Sleep -Seconds 1 }} }}; Remove-Item -LiteralPath '{}' -Force -ErrorAction SilentlyContinue",
        quote(&exe),
        quote(&dir)
    );
    let _ = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-Command", &script])
        .current_dir(std::env::temp_dir())
        .creation_flags(NO_WINDOW)
        .spawn();
}

#[tauri::command]
fn quit(app: AppHandle) {
    if UNINSTALLED.load(Ordering::SeqCst) {
        schedule_self_delete();
    }
    app.exit(0);
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![mode, info, install, uninstall, launch, quit])
        .run(tauri::generate_context!())
        .expect("не удалось запустить установщик");
}
