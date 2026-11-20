use std::borrow::Cow;
use std::collections::HashSet;
use std::error::Error;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use lofty::file::{AudioFile, TaggedFile, TaggedFileExt};
use lofty::probe::Probe;
use lofty::tag::Accessor;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

pub const AUDIO_EXTENSIONS: [&str; 5] = ["mp3", "flac", "wav", "ogg", "m4a"];

const PROGRESS_STEP: usize = 25;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackInfo {
    pub path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: f64,
    pub added_at: u64,
    pub error: Option<String>,
}

impl TrackInfo {
    fn failed(path: &Path, message: String) -> Self {
        Self {
            path: path.to_string_lossy().into_owned(),
            title: file_stem(path),
            artist: String::new(),
            album: String::new(),
            duration: 0.0,
            added_at: 0,
            error: Some(message),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanProgress {
    done: usize,
    total: usize,
}

#[tauri::command]
pub async fn scan_paths(app: AppHandle, paths: Vec<String>) -> Vec<TrackInfo> {
    tauri::async_runtime::spawn_blocking(move || scan_blocking(&app, &paths))
        .await
        .unwrap_or_else(|_| {
            vec![TrackInfo::failed(
                Path::new(""),
                "Сканирование прервалось из-за внутренней ошибки".to_string(),
            )]
        })
}

fn scan_blocking(app: &AppHandle, roots: &[String]) -> Vec<TrackInfo> {
    let (files, mut result) = collect_files(roots);
    let total = files.len();
    if total == 0 {
        return result;
    }

    let added_at = now_ms();
    let counter = AtomicUsize::new(0);
    let counter = &counter;

    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);
    let chunk_size = total.div_ceil(workers).max(1);

    let tracks: Vec<TrackInfo> = std::thread::scope(|scope| {
        let handles: Vec<_> = files
            .chunks(chunk_size)
            .map(|part| {
                scope.spawn(move || {
                    part.iter()
                        .map(|path| {
                            let track = read_track(path, added_at);
                            let done = counter.fetch_add(1, Ordering::Relaxed) + 1;
                            if done % PROGRESS_STEP == 0 || done == total {
                                let _ = app.emit("scan-progress", ScanProgress { done, total });
                            }
                            track
                        })
                        .collect::<Vec<TrackInfo>>()
                })
            })
            .collect();

        handles
            .into_iter()
            .flat_map(|handle| handle.join().unwrap_or_default())
            .collect()
    });

    result.extend(tracks);
    result
}

fn collect_files(roots: &[String]) -> (Vec<PathBuf>, Vec<TrackInfo>) {
    let mut files: Vec<PathBuf> = Vec::new();
    let mut errors: Vec<TrackInfo> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut stack: Vec<PathBuf> = Vec::new();

    for root in roots {
        let path = PathBuf::from(root);
        match fs::metadata(&path) {
            Ok(meta) if meta.is_dir() => stack.push(path),
            Ok(_) => {
                if !is_audio_file(&path) {
                    errors.push(TrackInfo::failed(
                        &path,
                        "Формат не поддерживается. Подходят mp3, flac, wav, ogg и m4a".to_string(),
                    ));
                } else if seen.insert(path.clone()) {
                    files.push(path);
                }
            }
            Err(err) => {
                let is_dir = !is_audio_file(&path);
                errors.push(TrackInfo::failed(&path, io_message(&err, is_dir)));
            }
        }
    }

    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(err) => {
                errors.push(TrackInfo::failed(&dir, io_message(&err, true)));
                continue;
            }
        };

        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };

            if file_type.is_dir() {
                if !is_system_dir(&path) {
                    stack.push(path);
                }
            } else if file_type.is_file() && is_audio_file(&path) && seen.insert(path.clone()) {
                files.push(path);
            }
        }
    }

    files.sort();
    (files, errors)
}

fn read_track(path: &Path, added_at: u64) -> TrackInfo {
    if let Err(err) = fs::File::open(path) {
        return TrackInfo::failed(path, io_message(&err, false));
    }

    let tagged = match open_tagged(path) {
        Ok(tagged) => tagged,
        Err(err) => {
            return TrackInfo::failed(
                path,
                format!("Файл повреждён или это не аудио ({})", error_chain(&*err)),
            );
        }
    };

    let duration = tagged.properties().duration().as_secs_f64();

    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());

    let title = tag
        .and_then(|t| clean(t.title()))
        .unwrap_or_else(|| file_stem(path));
    let artist = tag.and_then(|t| clean(t.artist())).unwrap_or_default();
    let album = tag.and_then(|t| clean(t.album())).unwrap_or_default();

    TrackInfo {
        path: path.to_string_lossy().into_owned(),
        title,
        artist,
        album,
        duration,
        added_at,
        error: None,
    }
}

pub(crate) fn open_tagged(path: &Path) -> Result<TaggedFile, Box<dyn Error>> {
    Ok(Probe::open(path)?.guess_file_type()?.read()?)
}

pub fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| AUDIO_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn is_system_dir(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .map(|name| name.starts_with('$') || name.eq_ignore_ascii_case("System Volume Information"))
        .unwrap_or(false)
}

fn clean(value: Option<Cow<'_, str>>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

fn file_stem(path: &Path) -> String {
    path.file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn io_message(err: &std::io::Error, is_dir: bool) -> String {
    match (err.kind(), is_dir) {
        (ErrorKind::NotFound, true) => {
            "Папка не найдена: возможно, её переместили или удалили".to_string()
        }
        (ErrorKind::NotFound, false) => {
            "Файл не найден: возможно, его переместили или удалили".to_string()
        }
        (ErrorKind::PermissionDenied, true) => "Нет доступа к папке".to_string(),
        (ErrorKind::PermissionDenied, false) => "Нет доступа к файлу".to_string(),
        (_, true) => format!("Не удалось прочитать папку ({err})"),
        (_, false) => format!("Не удалось прочитать файл ({err})"),
    }
}

fn error_chain(err: &dyn Error) -> String {
    let mut text = err.to_string();
    let mut source = err.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}
