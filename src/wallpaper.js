import { convertFileSrc } from '@tauri-apps/api/core';

const video = document.getElementById('wall');

function setSource(path) {
  video.src = convertFileSrc(path);
  video.play().catch(() => {
  });
}

window.setWallpaperSource = setSource;

const initial = new URLSearchParams(location.search).get('path');
if (initial) setSource(initial);

video.addEventListener('ended', () => {
  video.currentTime = 0;
  video.play().catch(() => {});
});

let coveredByWindows = false;

function syncPlayback() {
  if (coveredByWindows || document.hidden) video.pause();
  else video.play().catch(() => {});
}

window.setWallpaperPaused = (paused) => {
  coveredByWindows = Boolean(paused);
  syncPlayback();
};

document.addEventListener('visibilitychange', syncPlayback);
