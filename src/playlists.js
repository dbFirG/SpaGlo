const MAX_NAME_LENGTH = 60;

function makeId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function cleanName(name) {
  return String(name ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

export class Playlists {
  constructor() {
    this.list = [];
  }

  load(raw) {
    this.list = [];
    if (!Array.isArray(raw)) return;
    const ids = new Set();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const name = cleanName(item.name);
      if (!name) continue;
      let id = typeof item.id === 'string' && item.id ? item.id : makeId();
      if (ids.has(id)) id = makeId();
      ids.add(id);
      const paths = Array.isArray(item.paths) ? item.paths.filter((p) => typeof p === 'string') : [];
      this.list.push({
        id,
        name,
        paths: [...new Set(paths)],
        createdAt: Number(item.createdAt) || Date.now(),
      });
    }
  }

  serialize() {
    return this.list.map((playlist) => ({ ...playlist, paths: playlist.paths.slice() }));
  }

  get(id) {
    return this.list.find((playlist) => playlist.id === id) ?? null;
  }

  nameTaken(name, exceptId = null) {
    const wanted = cleanName(name).toLowerCase();
    return this.list.some((playlist) => playlist.id !== exceptId && playlist.name.toLowerCase() === wanted);
  }

  create(name, paths = []) {
    const clean = cleanName(name);
    if (!clean) return null;
    const playlist = { id: makeId(), name: clean, paths: [...new Set(paths)], createdAt: Date.now() };
    this.list.push(playlist);
    return playlist;
  }

  rename(id, name) {
    const playlist = this.get(id);
    const clean = cleanName(name);
    if (!playlist || !clean) return false;
    playlist.name = clean;
    return true;
  }

  remove(id) {
    const index = this.list.findIndex((playlist) => playlist.id === id);
    if (index < 0) return false;
    this.list.splice(index, 1);
    return true;
  }

  add(id, paths) {
    const playlist = this.get(id);
    if (!playlist) return 0;
    const have = new Set(playlist.paths);
    let added = 0;
    for (const path of paths) {
      if (have.has(path)) continue;
      have.add(path);
      playlist.paths.push(path);
      added += 1;
    }
    return added;
  }

  removeAt(id, index) {
    const playlist = this.get(id);
    if (!playlist || index < 0 || index >= playlist.paths.length) return null;
    return playlist.paths.splice(index, 1)[0];
  }

  move(id, from, to) {
    const playlist = this.get(id);
    if (!playlist) return false;
    const { paths } = playlist;
    if (from === to || from < 0 || to < 0 || from >= paths.length || to >= paths.length) return false;
    const [item] = paths.splice(from, 1);
    paths.splice(to, 0, item);
    return true;
  }

  forget(paths) {
    const targets = paths instanceof Set ? paths : new Set(paths);
    for (const playlist of this.list) {
      playlist.paths = playlist.paths.filter((path) => !targets.has(path));
    }
  }
}
