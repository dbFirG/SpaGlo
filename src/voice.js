const FILES = {
  error: '/voice/error.mp3',
  'add-music': '/voice/add-music.mp3',
};

const MIN_GAP_MS = 1500;
let enabled = false;
let lastAt = 0;
let current = null;

export function setVoiceEnabled(value) {
  enabled = Boolean(value);
  if (!enabled && current) {
    current.pause();
    current = null;
  }
}

export function playVoice(name) {
  if (!enabled || !FILES[name]) return;
  const now = performance.now();
  if (now - lastAt < MIN_GAP_MS) return;
  lastAt = now;
  current?.pause();
  current = new Audio(FILES[name]);
  current.volume = 0.9;
  current.play().catch(() => {});
}
