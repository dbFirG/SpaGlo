import { load } from '@tauri-apps/plugin-store';

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const SAVE_DELAY_MS = 400;

export const DEFAULT_SETTINGS = Object.freeze({
  volume: 0.8,
  muted: false,
  shuffle: false,
  repeat: 'off',
  sortKey: 'added',
  sortDir: 'desc',
  onboarded: false,
  eqGains: [],
  eqOn: false,
  adaptOpen: false,
  bindsOn: true,
  layout: {},
  miniPin: false,
  voiceOn: false,
  binds: {},
  animOpen: false,
  designV2: false,
  settingsOpen: [],
  ui: {},
  background: false,
  wallpaperAutopause: true,
  wallpaperPath: null,
  wallpaperOn: false,
  queue: [],
  lastPath: null,
  lastPosition: 0,
});

export const DEFAULT_LIBRARY = Object.freeze({
  folders: [],
  files: [],
  tracks: [],
  wallpapers: [],
  wallpaperFolders: [],
  wallpaperExcluded: [],
  playlists: [],
});

class KeyValueFile {
  constructor(file, defaults) {
    this.file = file;
    this.defaults = defaults;
    this.data = structuredClone(defaults);
    this.backend = null;
    this.saveTimer = null;
    this.pending = Promise.resolve();
    this.onError = null;
  }

  async init() {
    if (isTauri) {
      this.backend = await load(this.file, { autoSave: false });
      for (const [key, value] of await this.backend.entries()) {
        if (value !== null && value !== undefined) this.data[key] = value;
      }
    } else {
      try {
        const raw = localStorage.getItem(`spaglo:${this.file}`);
        if (raw) Object.assign(this.data, JSON.parse(raw));
      } catch {
      }
    }
  }

  get(key) {
    return this.data[key];
  }

  async reset() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.data = structuredClone(this.defaults);
    this.pending = Promise.resolve();
    try {
      if (this.backend) {
        await this.backend.clear();
        await this.backend.save();
      } else {
        localStorage.removeItem(`spaglo:${this.file}`);
      }
    } catch (err) {
      this.reportError(err);
    }
  }

  set(key, value) {
    this.data[key] = value;
    if (this.backend) {
      this.pending = this.pending
        .then(() => this.backend.set(key, value))
        .catch((err) => this.reportError(err));
    }
    this.scheduleSave();
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), SAVE_DELAY_MS);
  }

  async save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      if (this.backend) {
        await this.pending;
        await this.backend.save();
      } else {
        localStorage.setItem(`spaglo:${this.file}`, JSON.stringify(this.data));
      }
    } catch (err) {
      this.reportError(err);
    }
  }

  reportError(err) {
    console.error(`Не удалось сохранить ${this.file}:`, err);
    if (this.onError) this.onError(err);
  }
}

export const settings = new KeyValueFile('settings.json', DEFAULT_SETTINGS);

export const libraryFile = new KeyValueFile('library.json', DEFAULT_LIBRARY);

export async function initStore() {
  await Promise.all([settings.init(), libraryFile.init()]);
}

export function flushStore() {
  return Promise.all([settings.save(), libraryFile.save()]);
}
