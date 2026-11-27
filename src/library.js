const collator = new Intl.Collator(['ru', 'en'], { sensitivity: 'base', numeric: true });

export const SORT_KEYS = ['title', 'artist', 'added'];

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function plural(count, one, few, many) {
  const n = Math.abs(count) % 100;
  const n1 = n % 10;
  if (n > 10 && n < 20) return many;
  if (n1 === 1) return one;
  if (n1 >= 2 && n1 <= 4) return few;
  return many;
}

function normalizeTrack(raw) {
  if (!raw || typeof raw.path !== 'string' || raw.path === '') return null;
  return {
    path: raw.path,
    title: String(raw.title || '').trim() || fileName(raw.path),
    artist: String(raw.artist || '').trim(),
    album: String(raw.album || '').trim(),
    duration: Number(raw.duration) || 0,
    addedAt: Number(raw.addedAt) || 0,
  };
}

function fileName(path) {
  const name = path.split(/[\\/]/).pop() || path;
  return name.replace(/\.[^.]+$/, '');
}

const comparators = {
  title: (a, b) => collator.compare(a.title, b.title) || collator.compare(a.artist, b.artist),
  artist: (a, b) =>
    collator.compare(a.artist, b.artist) ||
    collator.compare(a.album, b.album) ||
    collator.compare(a.path, b.path),
};

export class Library {
  constructor() {
    this.tracks = [];
    this.byPath = new Map();
    this.searchKeys = new Map();
    this.view = [];

    this.query = '';
    this.sortKey = 'added';
    this.sortDir = 'desc';
  }

  get size() {
    return this.tracks.length;
  }

  get(path) {
    return this.byPath.get(path);
  }

  has(path) {
    return this.byPath.has(path);
  }

  index(track) {
    this.byPath.set(track.path, track);
    this.searchKeys.set(track.path, `${track.title} ${track.artist} ${track.album}`.toLowerCase());
  }

  setTracks(rawTracks) {
    this.tracks = [];
    this.byPath.clear();
    this.searchKeys.clear();
    for (const raw of Array.isArray(rawTracks) ? rawTracks : []) {
      const track = normalizeTrack(raw);
      if (!track || this.byPath.has(track.path)) continue;
      this.tracks.push(track);
      this.index(track);
    }
    this.refresh();
  }

  merge(rawTracks) {
    let added = 0;
    let updated = 0;
    for (const raw of rawTracks) {
      const track = normalizeTrack(raw);
      if (!track) continue;
      const existing = this.byPath.get(track.path);
      if (existing) {
        Object.assign(existing, track, { addedAt: existing.addedAt });
        this.index(existing);
        updated += 1;
      } else {
        this.tracks.push(track);
        this.index(track);
        added += 1;
      }
    }
    this.refresh();
    return { added, updated };
  }

  remove(predicate) {
    const removed = new Set();
    this.tracks = this.tracks.filter((track) => {
      if (!predicate(track)) return true;
      removed.add(track.path);
      this.byPath.delete(track.path);
      this.searchKeys.delete(track.path);
      return false;
    });
    if (removed.size > 0) this.refresh();
    return removed;
  }

  setQuery(query) {
    this.query = String(query || '').trim().toLowerCase();
    this.refresh();
  }

  setSort(key, dir) {
    this.sortKey = SORT_KEYS.includes(key) ? key : 'added';
    this.sortDir = dir === 'asc' ? 'asc' : 'desc';
    this.refresh();
  }

  refresh() {
    const words = this.query.split(/\s+/).filter(Boolean);
    const filtered =
      words.length === 0
        ? this.tracks.slice()
        : this.tracks.filter((track) => {
            const key = this.searchKeys.get(track.path);
            return words.every((word) => key.includes(word));
          });

    const sign = this.sortDir === 'asc' ? 1 : -1;
    if (this.sortKey === 'added') {
      filtered.sort(
        (a, b) => sign * (a.addedAt - b.addedAt) || collator.compare(a.path, b.path),
      );
    } else if (this.sortKey === 'artist') {
      filtered.sort((a, b) => {
        if (!a.artist !== !b.artist) return a.artist ? -1 : 1;
        return sign * comparators.artist(a, b);
      });
    } else {
      filtered.sort((a, b) => sign * comparators.title(a, b));
    }

    this.view = filtered;
  }

  visiblePaths() {
    return this.view.map((track) => track.path);
  }

  serialize() {
    return this.tracks;
  }
}

export class VirtualList {
  constructor(scroller, { rowHeight, createRow, fillRow, overscan = 8 }) {
    this.scroller = scroller;
    this.rowHeight = rowHeight;
    this.createRow = createRow;
    this.fillRow = fillRow;
    this.overscan = overscan;

    this.items = [];
    this.rendered = new Map();
    this.pool = [];
    this.frame = 0;

    this.spacer = document.createElement('div');
    this.spacer.className = 'track-list__spacer';
    scroller.append(this.spacer);

    scroller.addEventListener('scroll', () => this.schedule(), { passive: true });
    new ResizeObserver(() => this.schedule()).observe(scroller);
  }

  setItems(items) {
    this.items = items;
    this.spacer.style.height = `${items.length * this.rowHeight}px`;
    this.render(true);
  }

  setRowHeight(height) {
    if (height === this.rowHeight) return;
    this.rowHeight = height;
    for (const row of this.rendered.values()) {
      row.remove();
      this.pool.push(row);
    }
    this.rendered.clear();
    this.spacer.style.height = `${this.items.length * height}px`;
    this.render(true);
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render(false);
    });
  }

  refresh() {
    this.render(true);
  }

  render(force) {
    const { scrollTop, clientHeight } = this.scroller;
    const count = this.items.length;
    const first = Math.max(0, Math.floor(scrollTop / this.rowHeight) - this.overscan);
    const last = Math.min(
      count - 1,
      Math.ceil((scrollTop + clientHeight) / this.rowHeight) + this.overscan,
    );

    for (const [index, row] of this.rendered) {
      if (index < first || index > last) {
        row.remove();
        this.pool.push(row);
        this.rendered.delete(index);
      }
    }

    for (let index = first; index <= last; index++) {
      let row = this.rendered.get(index);
      if (row && !force) continue;

      if (!row) {
        row = this.pool.pop() ?? this.createRow();
        row.dataset.index = String(index);
        row.style.transform = `translateY(${index * this.rowHeight}px)`;
        this.rendered.set(index, row);
      }
      this.fillRow(row, this.items[index], index);
      if (!row.isConnected) this.scroller.append(row);
    }
  }

  indexFromEvent(event) {
    const row = event.target.closest?.('[data-index]');
    return row && this.scroller.contains(row) ? Number(row.dataset.index) : -1;
  }

  scrollToIndex(index, { center = false } = {}) {
    if (index < 0 || index >= this.items.length) return;
    const top = index * this.rowHeight;
    const { scrollTop, clientHeight } = this.scroller;

    if (center) {
      this.scroller.scrollTop = top - (clientHeight - this.rowHeight) / 2;
    } else if (top < scrollTop) {
      this.scroller.scrollTop = top;
    } else if (top + this.rowHeight > scrollTop + clientHeight) {
      this.scroller.scrollTop = top + this.rowHeight - clientHeight;
    }
    this.render(false);
  }
}
