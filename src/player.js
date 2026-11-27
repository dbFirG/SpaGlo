export const REPEAT_MODES = ['off', 'all', 'one'];

const RESTART_THRESHOLD_S = 3;

const MAX_ERRORS_IN_ROW = 5;

const clamp01 = (value) => Math.min(1, Math.max(0, Number(value) || 0));

function shuffleInPlace(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export class Player extends EventTarget {
  constructor({ resolve, toSrc }) {
    super();
    this.resolve = resolve;
    this.toSrc = toSrc;

    this.audio = new Audio();
    this.audio.preload = 'auto';

    this.current = null;
    this.source = 'context';

    this.context = [];
    this.order = [];
    this.pos = -1;

    this.queue = [];

    this.shuffle = false;
    this.repeat = 'off';
    this.volume = 0.8;
    this.muted = false;

    this.pendingSeek = 0;
    this.wantPlaying = false;
    this.errorsInRow = 0;

    this.bindAudio();
    this.applyVolume();
  }

  get playing() {
    return !this.audio.paused && !this.audio.ended && !this.audio.error;
  }

  get duration() {
    const real = this.audio.duration;
    if (Number.isFinite(real) && real > 0) return real;
    return this.current?.duration || 0;
  }

  get currentTime() {
    return this.audio.readyState >= 1 ? this.audio.currentTime : this.pendingSeek;
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  bindAudio() {
    const audio = this.audio;

    for (const type of ['play', 'playing', 'pause', 'waiting']) {
      audio.addEventListener(type, () => this.emit('state'));
    }
    for (const type of ['timeupdate', 'durationchange', 'seeked']) {
      audio.addEventListener(type, () => this.emit('time'));
    }

    audio.addEventListener('playing', () => {
      this.errorsInRow = 0;
    });

    audio.addEventListener('loadedmetadata', () => {
      if (this.pendingSeek > 0) {
        audio.currentTime = Math.min(this.pendingSeek, Math.max(0, audio.duration - 0.25));
        this.pendingSeek = 0;
      }
      this.emit('time');
    });

    audio.addEventListener('ended', () => this.handleEnded());

    audio.addEventListener('error', () => {
      if (!this.current) return;
      const wasPlaying = this.wantPlaying;
      this.emit('state');
      this.emit('trackerror', { track: this.current, wasPlaying });
    });
  }

  load(track, { autoplay = true, position = 0, source = 'context' } = {}) {
    this.current = track;
    this.source = source;
    this.pendingSeek = position > 0 ? position : 0;
    this.audio.src = this.toSrc(track.path);

    this.emit('trackchange', { track });
    this.emit('time');
    this.emit('queuechange');

    if (autoplay) {
      this.play();
    } else {
      this.wantPlaying = false;
      this.emit('state');
    }
  }

  unload() {
    this.current = null;
    this.wantPlaying = false;
    this.pendingSeek = 0;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.emit('trackchange', { track: null });
    this.emit('state');
    this.emit('time');
  }

  async play() {
    if (!this.current) return false;
    this.wantPlaying = true;
    try {
      await this.audio.play();
      return true;
    } catch (err) {
      if (err?.name === 'NotAllowedError') {
        this.wantPlaying = false;
        this.emit('state');
        this.emit('blocked');
      }
      return false;
    }
  }

  pause() {
    this.wantPlaying = false;
    this.audio.pause();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(seconds) {
    if (!this.current) return;
    const duration = this.duration;
    let target = Math.max(0, Number(seconds) || 0);
    if (duration > 0) target = Math.min(target, duration);

    if (this.audio.readyState >= 1) this.audio.currentTime = target;
    else this.pendingSeek = target;
    this.emit('time');
  }

  retry() {
    if (!this.current) return;
    const autoplay = this.wantPlaying;
    this.load(this.current, { autoplay, position: this.currentTime, source: this.source });
  }

  applyVolume() {
    this.audio.volume = this.volume ** 2;
    this.audio.muted = this.muted;
  }

  setVolume(value) {
    this.volume = clamp01(value);
    if (this.volume > 0) this.muted = false;
    this.applyVolume();
    this.emit('volumechange');
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.applyVolume();
    this.emit('volumechange');
  }

  toggleMute() {
    const silent = this.muted || this.volume === 0;
    if (silent && this.volume === 0) this.volume = 0.5;
    this.setMuted(!silent);
  }

  trackAt(pos) {
    if (pos < 0 || pos >= this.order.length) return undefined;
    return this.resolve(this.context[this.order[pos]]);
  }

  buildOrder(startIndex) {
    const order = Array.from({ length: this.context.length }, (_, index) => index);

    if (this.shuffle) {
      shuffleInPlace(order);
      if (startIndex >= 0) {
        const at = order.indexOf(startIndex);
        [order[0], order[at]] = [order[at], order[0]];
      }
    }

    this.order = order;
    if (startIndex < 0) this.pos = -1;
    else this.pos = this.shuffle ? 0 : startIndex;
  }

  playContext(paths, startPath = null) {
    this.context = paths.slice();
    const index = startPath ? this.context.indexOf(startPath) : -1;
    this.buildOrder(index);

    if (index >= 0) {
      const track = this.resolve(startPath);
      if (track) {
        this.load(track, { source: 'context' });
        return true;
      }
    }
    return this.next();
  }

  jumpTo(path) {
    const pos = this.order.indexOf(this.context.indexOf(path));
    const track = this.resolve(path);
    if (pos < 0 || !track) return false;
    this.pos = pos;
    this.load(track, { source: 'context' });
    return true;
  }

  restore(paths, path, position = 0) {
    const track = this.resolve(path);
    if (!track) return false;
    this.context = paths.slice();
    this.buildOrder(this.context.indexOf(path));
    this.load(track, { autoplay: false, position, source: 'context' });
    return true;
  }

  takeFromQueue() {
    let track;
    let changed = false;
    while (this.queue.length > 0 && !track) {
      track = this.resolve(this.queue.shift());
      changed = true;
    }
    if (changed) this.emit('queuechange');
    return track;
  }

  next({ auto = false } = {}) {
    const queued = this.takeFromQueue();
    if (queued) {
      this.load(queued, { source: 'queue' });
      return true;
    }

    const count = this.order.length;
    let pos = this.pos;

    for (let step = 0; step < count; step++) {
      pos += 1;
      if (pos >= count) {
        if (auto && this.repeat !== 'all') return false;
        if (this.shuffle) this.reshuffle();
        pos = 0;
      }
      const track = this.trackAt(pos);
      if (track) {
        this.pos = pos;
        this.load(track, { source: 'context' });
        return true;
      }
    }
    return false;
  }

  reshuffle() {
    const last = this.pos >= 0 ? this.order[this.pos] : -1;
    shuffleInPlace(this.order);
    if (this.order.length > 1 && this.order[0] === last) {
      [this.order[0], this.order[1]] = [this.order[1], this.order[0]];
    }
  }

  prev() {
    if (!this.current) return false;

    if (this.audio.currentTime > RESTART_THRESHOLD_S) {
      this.seek(0);
      return true;
    }

    if (this.source === 'queue') {
      const track = this.trackAt(this.pos);
      if (track) {
        this.load(track, { source: 'context' });
        return true;
      }
      this.seek(0);
      return true;
    }

    const count = this.order.length;
    let pos = this.pos;
    for (let step = 0; step < count; step++) {
      pos -= 1;
      if (pos < 0) {
        if (this.repeat !== 'all') break;
        pos = count - 1;
      }
      const track = this.trackAt(pos);
      if (track) {
        this.pos = pos;
        this.load(track, { source: 'context' });
        return true;
      }
    }

    this.seek(0);
    return true;
  }

  handleEnded() {
    if (this.repeat === 'one') {
      this.audio.currentTime = 0;
      this.play();
      return;
    }
    if (!this.next({ auto: true })) {
      this.wantPlaying = false;
      this.emit('state');
    }
  }

  skipAfterError() {
    this.errorsInRow += 1;
    if (this.errorsInRow >= MAX_ERRORS_IN_ROW) {
      this.errorsInRow = 0;
      this.wantPlaying = false;
      this.audio.pause();
      this.emit('state');
      this.emit('errorstop');
      return false;
    }
    const started = this.next({ auto: true });
    if (!started) {
      this.wantPlaying = false;
      this.audio.pause();
      this.emit('state');
    }
    return started;
  }

  setShuffle(enabled) {
    const currentIndex = this.pos >= 0 ? this.order[this.pos] : -1;
    this.shuffle = Boolean(enabled);
    this.buildOrder(currentIndex);
    this.emit('modechange');
    this.emit('queuechange');
  }

  setRepeat(mode) {
    this.repeat = REPEAT_MODES.includes(mode) ? mode : 'off';
    this.emit('modechange');
  }

  cycleRepeat() {
    const index = REPEAT_MODES.indexOf(this.repeat);
    this.setRepeat(REPEAT_MODES[(index + 1) % REPEAT_MODES.length]);
  }

  setQueue(paths) {
    this.queue = paths.filter((path) => this.resolve(path));
    this.emit('queuechange');
  }

  enqueue(paths, { next = false } = {}) {
    if (next) this.queue.unshift(...paths);
    else this.queue.push(...paths);
    this.emit('queuechange');
  }

  removeFromQueue(index) {
    if (index < 0 || index >= this.queue.length) return;
    this.queue.splice(index, 1);
    this.emit('queuechange');
  }

  moveInQueue(from, to) {
    const last = this.queue.length - 1;
    if (from < 0 || from > last) return;
    const target = Math.min(last, Math.max(0, to));
    if (target === from) return;
    const [path] = this.queue.splice(from, 1);
    this.queue.splice(target, 0, path);
    this.emit('queuechange');
  }

  clearQueue() {
    if (this.queue.length === 0) return;
    this.queue = [];
    this.emit('queuechange');
  }

  playFromQueue(index) {
    if (index < 0 || index >= this.queue.length) return;
    const [path] = this.queue.splice(index, 1);
    const track = this.resolve(path);
    this.emit('queuechange');
    if (track) this.load(track, { source: 'queue' });
  }

  upcoming(limit = 10) {
    const result = [];
    for (let pos = this.pos + 1; pos < this.order.length && result.length < limit; pos++) {
      const track = this.trackAt(pos);
      if (track) result.push(track);
    }
    return result;
  }

  previous(limit = 10) {
    const result = [];
    for (let pos = this.pos - 1; pos >= 0 && result.length < limit; pos--) {
      const track = this.trackAt(pos);
      if (track) result.push(track);
    }
    return result;
  }

  forget(removed) {
    this.queue = this.queue.filter((path) => !removed.has(path));
    if (this.current && removed.has(this.current.path)) this.unload();
    this.emit('queuechange');
  }
}
