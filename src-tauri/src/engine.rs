use std::collections::HashSet;
use std::fs::File;
use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::PictureType;
use lofty::tag::Accessor;
use souvlaki::{MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig, SeekDirection};
use rodio::source::SineWave;
use rodio::{Decoder, DeviceSinkBuilder, MixerDeviceSink, Player, Source};

use crate::equalizer::{EqShared, Equalizer};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, State};

const RESTART_THRESHOLD: f64 = 3.0;
const MAX_ERRORS_IN_ROW: u32 = 5;
const UPCOMING_LIMIT: usize = 50;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Cmd {
    PlayContext { paths: Vec<String>, start: Option<String> },
    JumpTo { path: String },
    Restore { paths: Vec<String>, path: String, position: f64 },
    Play,
    Pause,
    Toggle,
    Seek { seconds: f64 },
    SeekBy { delta: f64 },
    Next,
    Prev,
    Retry,
    SetVolume { value: f64 },
    SetMuted { muted: bool },
    ToggleMute,
    SetShuffle { enabled: bool },
    SetRepeat { mode: String },
    CycleRepeat,
    SetQueue { paths: Vec<String> },
    Enqueue { paths: Vec<String>, next: bool },
    RemoveFromQueue { index: usize },
    MoveInQueue { from: usize, to: usize },
    ClearQueue,
    PlayFromQueue { index: usize },
    Forget { paths: Vec<String> },
    Unload,
    UiVisible { visible: bool },
    SetEq { gains: Vec<f64>, enabled: bool },
    ToneStart { frequency: f64, level: f64 },
    ToneLevel { level: f64 },
    ToneStop,
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub current: Option<String>,
    pub source: String,
    pub queue: Vec<String>,
    pub upcoming: Vec<String>,
    pub previous: Vec<String>,
    pub shuffle: bool,
    pub repeat: String,
    pub volume: f64,
    pub muted: bool,
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
}

pub struct EngineHandle {
    tx: Sender<Cmd>,
    snapshot: Arc<Mutex<Snapshot>>,
}

impl EngineHandle {
    pub fn send(&self, cmd: Cmd) {
        let _ = self.tx.send(cmd);
    }
}

#[tauri::command]
pub fn player_send(engine: State<'_, EngineHandle>, cmd: Cmd) {
    engine.send(cmd);
}

#[tauri::command]
pub fn player_snapshot(engine: State<'_, EngineHandle>) -> Snapshot {
    match engine.snapshot.lock() {
        Ok(snapshot) => snapshot.clone(),
        Err(_) => Snapshot::default(),
    }
}

pub fn spawn(app: AppHandle) -> EngineHandle {
    let (tx, rx) = mpsc::channel::<Cmd>();
    let snapshot = Arc::new(Mutex::new(Snapshot {
        repeat: "off".to_string(),
        source: "context".to_string(),
        volume: 0.8,
        ..Snapshot::default()
    }));
    let shared = snapshot.clone();
    let hwnd = main_hwnd(&app);
    let events = tx.clone();

    thread::spawn(move || {
        let mut engine = Engine::new(app, shared);
        engine.init_system_player(hwnd, events);
        loop {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(cmd) => engine.handle(cmd),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            engine.tick();
        }
    });

    EngineHandle { tx, snapshot }
}

#[derive(Clone, Copy, PartialEq)]
enum Repeat {
    Off,
    All,
    One,
}

impl Repeat {
    fn parse(text: &str) -> Repeat {
        match text {
            "all" => Repeat::All,
            "one" => Repeat::One,
            _ => Repeat::Off,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Repeat::Off => "off",
            Repeat::All => "all",
            Repeat::One => "one",
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Origin {
    Context,
    Queue,
}

struct Engine {
    app: AppHandle,
    shared: Arc<Mutex<Snapshot>>,
    device: Option<MixerDeviceSink>,
    player: Option<Player>,
    current: Option<String>,
    source: Origin,
    context: Vec<String>,
    order: Vec<usize>,
    pos: isize,
    queue: Vec<String>,
    dead: HashSet<String>,
    shuffle: bool,
    repeat: Repeat,
    volume: f64,
    muted: bool,
    want_playing: bool,
    errors_in_row: u32,
    duration: f64,
    ui_visible: bool,
    last_time: Instant,
    last_sync: Instant,
    eq: Arc<EqShared>,
    tone: Option<Player>,
    media: Option<MediaControls>,
    meta_for: Option<String>,
    cover_flip: bool,
    rng: u64,
}

impl Engine {
    fn new(app: AppHandle, shared: Arc<Mutex<Snapshot>>) -> Engine {
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x9E37_79B9_7F4A_7C15)
            | 1;
        Engine {
            app,
            shared,
            device: None,
            player: None,
            current: None,
            source: Origin::Context,
            context: Vec::new(),
            order: Vec::new(),
            pos: -1,
            queue: Vec::new(),
            dead: HashSet::new(),
            shuffle: false,
            repeat: Repeat::Off,
            volume: 0.8,
            muted: false,
            want_playing: false,
            errors_in_row: 0,
            duration: 0.0,
            ui_visible: false,
            last_time: Instant::now(),
            last_sync: Instant::now(),
            eq: EqShared::new(),
            tone: None,
            media: None,
            meta_for: None,
            cover_flip: false,
            rng: seed,
        }
    }

    fn random(&mut self) -> u64 {
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 7;
        self.rng ^= self.rng << 17;
        self.rng
    }

    fn shuffle_list(&mut self, list: &mut Vec<usize>) {
        let mut i = list.len();
        while i > 1 {
            i -= 1;
            let j = (self.random() % (i as u64 + 1)) as usize;
            list.swap(i, j);
        }
    }

    fn position(&self) -> f64 {
        match &self.player {
            Some(player) => player.get_pos().as_secs_f64(),
            None => 0.0,
        }
    }

    fn is_playing(&self) -> bool {
        match &self.player {
            Some(player) => self.want_playing && !player.is_paused() && !player.empty(),
            None => false,
        }
    }

    fn publish(&mut self) {
        let snapshot = Snapshot {
            current: self.current.clone(),
            source: if self.source == Origin::Queue { "queue" } else { "context" }.to_string(),
            queue: self.queue.clone(),
            upcoming: self.upcoming(),
            previous: self.previous_tracks(),
            shuffle: self.shuffle,
            repeat: self.repeat.name().to_string(),
            volume: self.volume,
            muted: self.muted,
            playing: self.is_playing(),
            position: self.position(),
            duration: self.duration,
        };
        if let Ok(mut slot) = self.shared.lock() {
            *slot = snapshot.clone();
        }
        self.update_system_player(&snapshot);
        let _ = self.app.emit("player-snapshot", snapshot);
    }

    fn init_system_player(&mut self, hwnd: usize, events: Sender<Cmd>) {
        if hwnd == 0 {
            return;
        }
        let config = PlatformConfig {
            dbus_name: "spaglo",
            display_name: "SpaGlo",
            hwnd: Some(hwnd as *mut std::ffi::c_void),
        };
        let Ok(mut controls) = MediaControls::new(config) else { return };
        let attached = controls.attach(move |event| {
            let cmd = match event {
                MediaControlEvent::Play => Cmd::Play,
                MediaControlEvent::Pause | MediaControlEvent::Stop => Cmd::Pause,
                MediaControlEvent::Toggle => Cmd::Toggle,
                MediaControlEvent::Next => Cmd::Next,
                MediaControlEvent::Previous => Cmd::Prev,
                MediaControlEvent::Seek(SeekDirection::Forward) => Cmd::SeekBy { delta: 10.0 },
                MediaControlEvent::Seek(SeekDirection::Backward) => Cmd::SeekBy { delta: -10.0 },
                MediaControlEvent::SetPosition(MediaPosition(position)) => Cmd::Seek { seconds: position.as_secs_f64() },
                _ => return,
            };
            let _ = events.send(cmd);
        });
        if attached.is_ok() {
            self.media = Some(controls);
        }
    }

    /// Окошко громкости и экран блокировки Windows: название, исполнитель, обложка, кнопки
    fn update_system_player(&mut self, snapshot: &Snapshot) {
        let Some(mut media) = self.media.take() else { return };

        if self.meta_for != snapshot.current {
            self.meta_for = snapshot.current.clone();
            if let Some(path) = &snapshot.current {
                let meta = read_meta(Path::new(path));
                self.cover_flip = !self.cover_flip;
                let cover = write_cover(meta.cover.as_deref(), self.cover_flip);
                let url = cover.map(|file| format!("file://{}", file.display()));
                let _ = media.set_metadata(MediaMetadata {
                    title: Some(&meta.title),
                    artist: Some(&meta.artist),
                    album: Some(&meta.album),
                    cover_url: url.as_deref(),
                    duration: Some(Duration::from_secs_f64(snapshot.duration.max(0.0))),
                });
            }
        }

        let progress = Some(MediaPosition(Duration::from_secs_f64(snapshot.position.max(0.0))));
        let state = if snapshot.current.is_none() {
            MediaPlayback::Stopped
        } else if snapshot.playing {
            MediaPlayback::Playing { progress }
        } else {
            MediaPlayback::Paused { progress }
        };
        let _ = media.set_playback(state);
        self.media = Some(media);
    }

    fn emit_time(&self) {
        let _ = self.app.emit(
            "player-time",
            json!({ "position": self.position(), "duration": self.duration }),
        );
    }

    fn track_at(&self, pos: isize) -> Option<String> {
        if pos < 0 || pos as usize >= self.order.len() {
            return None;
        }
        let path = self.context.get(self.order[pos as usize])?;
        if self.dead.contains(path) {
            None
        } else {
            Some(path.clone())
        }
    }

    fn previous_tracks(&self) -> Vec<String> {
        let mut result = Vec::new();
        let mut pos = self.pos - 1;
        while pos >= 0 && result.len() < 10 {
            if let Some(path) = self.track_at(pos) {
                result.push(path);
            }
            pos -= 1;
        }
        result
    }

    fn upcoming(&self) -> Vec<String> {
        let mut result = Vec::new();
        let mut pos = self.pos + 1;
        while (pos as usize) < self.order.len() && result.len() < UPCOMING_LIMIT {
            if let Some(path) = self.track_at(pos) {
                result.push(path);
            }
            pos += 1;
        }
        result
    }

    fn build_order(&mut self, start: isize) {
        let mut order: Vec<usize> = (0..self.context.len()).collect();
        if self.shuffle {
            self.shuffle_list(&mut order);
            if start >= 0 {
                if let Some(at) = order.iter().position(|&i| i as isize == start) {
                    order.swap(0, at);
                }
            }
        }
        self.order = order;
        self.pos = if start < 0 {
            -1
        } else if self.shuffle {
            0
        } else {
            start
        };
    }

    fn reshuffle(&mut self) {
        let last = if self.pos >= 0 { self.order[self.pos as usize] as isize } else { -1 };
        let mut order = std::mem::take(&mut self.order);
        self.shuffle_list(&mut order);
        if order.len() > 1 && order[0] as isize == last {
            order.swap(0, 1);
        }
        self.order = order;
    }

    fn apply_volume(&self) {
        if let Some(player) = &self.player {
            let value = if self.muted { 0.0 } else { self.volume * self.volume };
            player.set_volume(value as f32);
        }
    }

    fn mixer_ready(&mut self) -> Result<(), String> {
        if self.device.is_none() {
            let device = DeviceSinkBuilder::open_default_sink()
                .map_err(|_| "Не найдено устройство вывода звука".to_string())?;
            self.device = Some(device);
        }
        Ok(())
    }

    fn try_load(&mut self, path: &str, autoplay: bool, position: f64, source: Origin) -> Result<(), String> {
        self.player = None;
        self.current = Some(path.to_string());
        self.source = source;
        self.duration = 0.0;

        let file = File::open(path).map_err(|err| match err.kind() {
            std::io::ErrorKind::NotFound => "Файл не найден: возможно, его переместили или удалили".to_string(),
            std::io::ErrorKind::PermissionDenied => "Нет доступа к файлу".to_string(),
            _ => "Не удалось открыть файл".to_string(),
        })?;
        let decoder = Decoder::try_from(file)
            .map_err(|_| "Не удалось воспроизвести: файл повреждён или формат не поддерживается".to_string())?;

        self.mixer_ready()?;
        let duration = decoder
            .total_duration()
            .map(|d| d.as_secs_f64())
            .filter(|d| *d > 0.0)
            .or_else(|| tag_duration(Path::new(path)))
            .unwrap_or(0.0);
        self.duration = duration;

        let player = Player::connect_new(self.device.as_ref().map(|d| d.mixer()).ok_or("Нет устройства звука")?);
        if !autoplay {
            player.pause();
        }
        player.append(Equalizer::new(decoder, self.eq.clone()));
        if position > 0.0 {
            let target = if duration > 0.0 { position.min((duration - 0.25).max(0.0)) } else { position };
            let _ = player.try_seek(Duration::from_secs_f64(target));
        }
        self.player = Some(player);
        self.want_playing = autoplay;
        self.apply_volume();
        Ok(())
    }

    fn load(&mut self, path: &str, autoplay: bool, position: f64, source: Origin) {
        match self.try_load(path, autoplay, position, source) {
            Ok(()) => self.publish(),
            Err(message) => self.fail(path, &message),
        }
    }

    fn fail(&mut self, path: &str, message: &str) {
        self.player = None;
        let _ = self.app.emit("player-error", json!({ "path": path, "message": message }));
        self.errors_in_row += 1;
        if self.errors_in_row >= MAX_ERRORS_IN_ROW {
            self.errors_in_row = 0;
            self.want_playing = false;
            let _ = self.app.emit("player-errorstop", json!({}));
            self.publish();
            return;
        }
        if !self.next(true) {
            self.want_playing = false;
            self.publish();
        }
    }

    fn take_from_queue(&mut self) -> Option<String> {
        while !self.queue.is_empty() {
            let path = self.queue.remove(0);
            if !self.dead.contains(&path) {
                return Some(path);
            }
        }
        None
    }

    fn next(&mut self, auto: bool) -> bool {
        if let Some(path) = self.take_from_queue() {
            self.load(&path, true, 0.0, Origin::Queue);
            return true;
        }
        let count = self.order.len() as isize;
        let mut pos = self.pos;
        for _ in 0..count {
            pos += 1;
            if pos >= count {
                if auto && self.repeat != Repeat::All {
                    return false;
                }
                if self.shuffle {
                    self.reshuffle();
                }
                pos = 0;
            }
            if let Some(path) = self.track_at(pos) {
                self.pos = pos;
                self.load(&path, true, 0.0, Origin::Context);
                return true;
            }
        }
        false
    }

    fn prev(&mut self) {
        if self.current.is_none() {
            return;
        }
        if self.position() > RESTART_THRESHOLD {
            self.seek(0.0);
            return;
        }
        if self.source == Origin::Queue {
            if let Some(path) = self.track_at(self.pos) {
                self.load(&path, true, 0.0, Origin::Context);
            } else {
                self.seek(0.0);
            }
            return;
        }
        let count = self.order.len() as isize;
        let mut pos = self.pos;
        for _ in 0..count {
            pos -= 1;
            if pos < 0 {
                if self.repeat != Repeat::All {
                    break;
                }
                pos = count - 1;
            }
            if let Some(path) = self.track_at(pos) {
                self.pos = pos;
                self.load(&path, true, 0.0, Origin::Context);
                return;
            }
        }
        self.seek(0.0);
    }

    fn seek(&mut self, seconds: f64) {
        if let Some(player) = &self.player {
            let mut target = seconds.max(0.0);
            if self.duration > 0.0 {
                target = target.min(self.duration);
            }
            let _ = player.try_seek(Duration::from_secs_f64(target));
        }
        self.publish();
    }

    fn handle_ended(&mut self) {
        if self.repeat == Repeat::One {
            if let Some(path) = self.current.clone() {
                let source = self.source;
                self.load(&path, true, 0.0, source);
                return;
            }
        }
        if !self.next(true) {
            self.want_playing = false;
            self.publish();
        }
    }

    fn tick(&mut self) {
        let finished = match &self.player {
            Some(player) => self.want_playing && !player.is_paused() && player.empty(),
            None => false,
        };
        if finished {
            self.handle_ended();
            return;
        }
        if self.is_playing() && self.position() > 0.5 {
            self.errors_in_row = 0;
        }
        if self.current.is_some() && self.last_sync.elapsed() >= Duration::from_millis(250) {
            self.last_sync = Instant::now();
            let (position, playing) = (self.position(), self.is_playing());
            if let Ok(mut slot) = self.shared.lock() {
                slot.position = position;
                slot.playing = playing;
            }
        }
        if self.ui_visible
            && self.current.is_some()
            && self.is_playing()
            && self.last_time.elapsed() >= Duration::from_millis(250)
        {
            self.last_time = Instant::now();
            self.emit_time();
        }
    }

    fn unload(&mut self) {
        self.player = None;
        self.current = None;
        self.want_playing = false;
        self.duration = 0.0;
        self.publish();
    }

    fn handle(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::PlayContext { paths, start } => {
                self.context = paths;
                self.dead.clear();
                let index = start
                    .as_ref()
                    .and_then(|path| self.context.iter().position(|item| item == path))
                    .map(|i| i as isize)
                    .unwrap_or(-1);
                self.build_order(index);
                if index >= 0 {
                    if let Some(path) = start {
                        self.load(&path, true, 0.0, Origin::Context);
                        return;
                    }
                }
                if !self.next(false) {
                    self.publish();
                }
            }
            Cmd::JumpTo { path } => {
                let index = self.context.iter().position(|item| *item == path);
                let pos = index.and_then(|i| self.order.iter().position(|&o| o == i));
                if let Some(pos) = pos {
                    self.pos = pos as isize;
                    self.load(&path, true, 0.0, Origin::Context);
                }
            }
            Cmd::Restore { paths, path, position } => {
                self.context = paths;
                self.dead.clear();
                let index = self.context.iter().position(|item| *item == path).map(|i| i as isize).unwrap_or(-1);
                self.build_order(index);
                if self.try_load(&path, false, position, Origin::Context).is_err() {
                    self.current = None;
                    self.player = None;
                    self.duration = 0.0;
                }
                self.publish();
            }
            Cmd::Play => {
                if let Some(player) = &self.player {
                    self.want_playing = true;
                    player.play();
                }
                self.publish();
            }
            Cmd::Pause => {
                self.want_playing = false;
                if let Some(player) = &self.player {
                    player.pause();
                }
                self.publish();
            }
            Cmd::Toggle => {
                if self.is_playing() {
                    self.handle(Cmd::Pause);
                } else {
                    self.handle(Cmd::Play);
                }
            }
            Cmd::Seek { seconds } => self.seek(seconds),
            Cmd::SeekBy { delta } => {
                let target = self.position() + delta;
                self.seek(target);
            }
            Cmd::Next => {
                if !self.next(false) {
                    self.publish();
                }
            }
            Cmd::Prev => {
                self.prev();
                self.publish();
            }
            Cmd::Retry => {
                if let Some(path) = self.current.clone() {
                    let position = self.position();
                    let autoplay = self.want_playing;
                    let source = self.source;
                    self.load(&path, autoplay, position, source);
                }
            }
            Cmd::SetVolume { value } => {
                self.volume = value.clamp(0.0, 1.0);
                if self.volume > 0.0 {
                    self.muted = false;
                }
                self.apply_volume();
                self.publish();
            }
            Cmd::SetMuted { muted } => {
                self.muted = muted;
                self.apply_volume();
                self.publish();
            }
            Cmd::ToggleMute => {
                let silent = self.muted || self.volume == 0.0;
                if silent && self.volume == 0.0 {
                    self.volume = 0.5;
                }
                self.muted = !silent;
                self.apply_volume();
                self.publish();
            }
            Cmd::SetShuffle { enabled } => {
                let current = if self.pos >= 0 { self.order[self.pos as usize] as isize } else { -1 };
                self.shuffle = enabled;
                self.build_order(current);
                self.publish();
            }
            Cmd::SetRepeat { mode } => {
                self.repeat = Repeat::parse(&mode);
                self.publish();
            }
            Cmd::CycleRepeat => {
                self.repeat = match self.repeat {
                    Repeat::Off => Repeat::All,
                    Repeat::All => Repeat::One,
                    Repeat::One => Repeat::Off,
                };
                self.publish();
            }
            Cmd::SetQueue { paths } => {
                self.queue = paths;
                self.publish();
            }
            Cmd::Enqueue { paths, next } => {
                if next {
                    let mut merged = paths;
                    merged.extend(std::mem::take(&mut self.queue));
                    self.queue = merged;
                } else {
                    self.queue.extend(paths);
                }
                self.publish();
            }
            Cmd::RemoveFromQueue { index } => {
                if index < self.queue.len() {
                    self.queue.remove(index);
                }
                self.publish();
            }
            Cmd::MoveInQueue { from, to } => {
                if from < self.queue.len() {
                    let target = to.min(self.queue.len() - 1);
                    if target != from {
                        let item = self.queue.remove(from);
                        self.queue.insert(target, item);
                    }
                }
                self.publish();
            }
            Cmd::ClearQueue => {
                self.queue.clear();
                self.publish();
            }
            Cmd::PlayFromQueue { index } => {
                if index < self.queue.len() {
                    let path = self.queue.remove(index);
                    self.load(&path, true, 0.0, Origin::Queue);
                }
            }
            Cmd::Forget { paths } => {
                for path in &paths {
                    self.dead.insert(path.clone());
                }
                self.queue.retain(|item| !paths.contains(item));
                if self.current.as_ref().map(|c| paths.contains(c)).unwrap_or(false) {
                    self.unload();
                } else {
                    self.publish();
                }
            }
            Cmd::Unload => self.unload(),
            Cmd::SetEq { gains, enabled } => self.eq.set(&gains, enabled),
            Cmd::ToneStart { frequency, level } => {
                self.tone = None;
                if self.mixer_ready().is_ok() {
                    if let Some(device) = self.device.as_ref() {
                        let tone = Player::connect_new(device.mixer());
                        tone.set_volume(tone_amplitude(level));
                        tone.append(SineWave::new(frequency as f32));
                        self.tone = Some(tone);
                    }
                }
            }
            Cmd::ToneLevel { level } => {
                if let Some(tone) = &self.tone {
                    tone.set_volume(tone_amplitude(level));
                }
            }
            Cmd::ToneStop => self.tone = None,
            Cmd::UiVisible { visible } => {
                self.ui_visible = visible;
                if visible {
                    self.publish();
                    self.emit_time();
                }
            }
        }
    }
}

fn tag_duration(path: &Path) -> Option<f64> {
    let file = crate::tracks::open_tagged(path).ok()?;
    let seconds = file.properties().duration().as_secs_f64();
    if seconds > 0.0 {
        Some(seconds)
    } else {
        None
    }
}

struct Meta {
    title: String,
    artist: String,
    album: String,
    cover: Option<Vec<u8>>,
}

const PLACEHOLDER_COVER: &[u8] = include_bytes!("placeholder.png");

fn read_meta(path: &Path) -> Meta {
    let stem = path
        .file_stem()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut meta = Meta { title: stem, artist: String::new(), album: String::new(), cover: None };

    let Ok(tagged) = crate::tracks::open_tagged(path) else { return meta };
    if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
        if let Some(title) = tag.title().filter(|text| !text.trim().is_empty()) {
            meta.title = title.to_string();
        }
        if let Some(artist) = tag.artist() {
            meta.artist = artist.to_string();
        }
        if let Some(album) = tag.album() {
            meta.album = album.to_string();
        }
    }
    let pictures = || tagged.tags().iter().flat_map(|tag| tag.pictures().iter());
    meta.cover = pictures()
        .find(|picture| picture.pic_type() == PictureType::CoverFront)
        .or_else(|| pictures().next())
        .map(|picture| picture.data().to_vec())
        .filter(|data| !data.is_empty());
    meta
}

/// Обложка кладётся во временный файл: Windows читает картинку для плеера из файла.
/// Файлов два и они чередуются, чтобы система не показала старую картинку из кэша.
fn write_cover(data: Option<&[u8]>, flip: bool) -> Option<std::path::PathBuf> {
    let bytes = data.unwrap_or(PLACEHOLDER_COVER);
    let extension = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) { "png" } else { "jpg" };
    let name = format!("spaglo-cover-{}.{}", if flip { "a" } else { "b" }, extension);
    let file = std::env::temp_dir().join(name);
    std::fs::write(&file, bytes).ok()?;
    Some(file)
}

fn main_hwnd(app: &AppHandle) -> usize {
    use tauri::Manager;
    match app.get_webview_window("main").and_then(|window| window.hwnd().ok()) {
        Some(hwnd) => hwnd.0 as usize,
        None => 0,
    }
}

fn tone_amplitude(level: f64) -> f32 {
    let level = level.clamp(0.0, 1.0);
    if level < 0.01 {
        return 0.0;
    }
    (10f64.powf((level * 60.0 - 60.0) / 20.0) * 0.5) as f32
}
