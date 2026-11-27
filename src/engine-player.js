import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

const REPEAT_MODES = ['off', 'all', 'one'];
const clamp01 = (value) => Math.min(1, Math.max(0, Number(value) || 0));

const EMPTY = {
  current: null,
  source: 'context',
  queue: [],
  upcoming: [],
  previous: [],
  shuffle: false,
  repeat: 'off',
  volume: 0.8,
  muted: false,
  playing: false,
  position: 0,
  duration: 0,
};

export class NativePlayer extends EventTarget {
  constructor({ resolve }) {
    super();
    this.resolve = resolve;
    this.state = { ...EMPTY };
    this.current = null;
  }

  async init() {
    await listen('player-snapshot', (event) => this.apply(event.payload));
    await listen('player-time', (event) => {
      this.state.position = event.payload.position;
      this.state.duration = event.payload.duration;
      this.emit('time');
    });
    await listen('player-error', (event) => {
      const { path, message } = event.payload;
      this.emit('nativeerror', { track: this.resolve(path), path, message });
    });
    await listen('player-errorstop', () => this.emit('errorstop'));
    this.apply(await invoke('player_snapshot'));
    this.send('uiVisible', { visible: !document.hidden });
  }

  send(type, data = {}) {
    invoke('player_send', { cmd: { type, ...data } }).catch(() => {});
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  apply(next) {
    const before = this.state;
    this.state = next;
    this.current = next.current ? this.resolve(next.current) ?? null : null;

    if (before.current !== next.current) {
      this.emit('trackchange', { track: this.current });
      this.emit('queuechange');
    }
    if (before.playing !== next.playing) this.emit('state');
    if (before.queue.join('\n') !== next.queue.join('\n')) this.emit('queuechange');
    if (before.shuffle !== next.shuffle || before.repeat !== next.repeat) this.emit('modechange');
    if (before.volume !== next.volume || before.muted !== next.muted) this.emit('volumechange');
    this.emit('time');
  }

  get playing() {
    return this.state.playing;
  }

  get duration() {
    return this.state.duration > 0 ? this.state.duration : this.current?.duration || 0;
  }

  get currentTime() {
    return this.state.position;
  }

  get queue() {
    return this.state.queue;
  }

  get shuffle() {
    return this.state.shuffle;
  }

  get repeat() {
    return this.state.repeat;
  }

  set repeat(mode) {
    const value = REPEAT_MODES.includes(mode) ? mode : 'off';
    this.state.repeat = value;
    this.send('setRepeat', { mode: value });
  }

  get volume() {
    return this.state.volume;
  }

  set volume(value) {
    this.state.volume = clamp01(value);
    this.send('setVolume', { value: this.state.volume });
  }

  get muted() {
    return this.state.muted;
  }

  playContext(paths, startPath = null) {
    this.send('playContext', { paths, start: startPath });
    return true;
  }

  jumpTo(path) {
    this.send('jumpTo', { path });
    return true;
  }

  restore(paths, path, position = 0) {
    if (!this.resolve(path)) return false;
    this.send('restore', { paths, path, position });
    return true;
  }

  async play() {
    this.send('play');
    return true;
  }

  pause() {
    this.send('pause');
  }

  toggle() {
    this.send('toggle');
  }

  seek(seconds) {
    if (!this.current) return;
    let target = Math.max(0, Number(seconds) || 0);
    if (this.duration > 0) target = Math.min(target, this.duration);
    this.state.position = target;
    this.emit('time');
    this.send('seek', { seconds: target });
  }

  next() {
    this.send('next');
    return true;
  }

  prev() {
    this.send('prev');
    return true;
  }

  retry() {
    this.send('retry');
  }

  unload() {
    this.send('unload');
  }

  skipAfterError() {
    return true;
  }

  setVolume(value) {
    this.state.volume = clamp01(value);
    if (this.state.volume > 0) this.state.muted = false;
    this.emit('volumechange');
    this.send('setVolume', { value: this.state.volume });
  }

  setMuted(muted) {
    this.state.muted = Boolean(muted);
    this.emit('volumechange');
    this.send('setMuted', { muted: this.state.muted });
  }

  toggleMute() {
    const silent = this.state.muted || this.state.volume === 0;
    if (silent && this.state.volume === 0) this.state.volume = 0.5;
    this.state.muted = !silent;
    this.emit('volumechange');
    this.send('toggleMute');
  }

  setShuffle(enabled) {
    this.send('setShuffle', { enabled: Boolean(enabled) });
  }

  setRepeat(mode) {
    this.send('setRepeat', { mode: REPEAT_MODES.includes(mode) ? mode : 'off' });
  }

  cycleRepeat() {
    this.send('cycleRepeat');
  }

  setQueue(paths) {
    this.send('setQueue', { paths: paths.filter((path) => this.resolve(path)) });
  }

  enqueue(paths, { next = false } = {}) {
    this.send('enqueue', { paths, next });
  }

  removeFromQueue(index) {
    this.send('removeFromQueue', { index });
  }

  moveInQueue(from, to) {
    this.send('moveInQueue', { from, to });
  }

  clearQueue() {
    this.send('clearQueue');
  }

  playFromQueue(index) {
    this.send('playFromQueue', { index });
  }

  upcoming(limit = 10) {
    const result = [];
    for (const path of this.state.upcoming) {
      const track = this.resolve(path);
      if (track) result.push(track);
      if (result.length >= limit) break;
    }
    return result;
  }

  previous(limit = 10) {
    const result = [];
    for (const path of this.state.previous) {
      const track = this.resolve(path);
      if (track) result.push(track);
      if (result.length >= limit) break;
    }
    return result;
  }

  forget(removed) {
    this.send('forget', { paths: [...removed] });
  }

  setUiVisible(visible) {
    this.send('uiVisible', { visible });
  }
}
