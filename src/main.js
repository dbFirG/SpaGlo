import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getVersion } from '@tauri-apps/api/app';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open } from '@tauri-apps/plugin-dialog';
import { isRegistered, register, unregister } from '@tauri-apps/plugin-global-shortcut';

import { Library, VirtualList, formatDuration, plural } from './library.js';
import { Player } from './player.js';
import {
  ACCENTS,
  BACKGROUNDS,
  DEFAULT_UI,
  RADII,
  ZOOMS,
  accentValue,
  applyUiStyles,
  backgroundValue,
  normalizeUi,
} from './appearance.js';
import { Playlists, cleanName } from './playlists.js';
import { flushStore, initStore, isTauri, libraryFile, settings } from './store.js';

const AUDIO_EXTENSIONS = ['mp3', 'flac', 'wav', 'ogg', 'm4a'];
const ROW_HEIGHT = 46;
const COVER_CACHE_LIMIT = 24;
const UPNEXT_LIMIT = 8;
const UNKNOWN_ARTIST = 'Неизвестный исполнитель';
const SVG_NS = 'http://www.w3.org/2000/svg';

const REPEAT_TITLES = {
  off: 'Повтор выключен',
  all: 'Повторять весь список',
  one: 'Повторять один трек',
};

const $ = (id) => document.getElementById(id);

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function icon(name, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `icon ${className}`.trim());
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const errorText = (err) => (typeof err === 'string' ? err : err?.message || String(err));
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
const tracksWord = (n) => plural(n, 'трек', 'трека', 'треков');
const formatCount = (n) => n.toLocaleString('ru-RU');

function isInside(path, folder) {
  const base = folder.replace(/[\\/]+$/, '').toLowerCase();
  const target = path.toLowerCase();
  return target.startsWith(`${base}\\`) || target.startsWith(`${base}/`);
}

function paintRange(input) {
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  const percent = max > min ? ((Number(input.value) - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--p', `${percent}%`);
}

const library = new Library();
const player = new Player({
  resolve: (path) => library.get(path),
  toSrc: (path) => (isTauri ? convertFileSrc(path) : path),
});

let folders = [];
let files = [];
let unavailableRoots = new Set();
let selectedPath = null;
let currentView = 'library';
let uiSuspended = false;
let scanning = false;
let seeking = false;

const dom = {
  search: $('search'),
  searchClear: $('search-clear'),
  sort: $('sort'),
  scan: $('scan'),
  scanLabel: $('scan-label'),
  scanFill: $('scan-fill'),
  trackList: $('track-list'),
  seek: $('seek'),
  volume: $('volume'),
  toasts: $('toasts'),
  menu: $('menu'),
  modal: $('modal'),
  queueList: $('queue-list'),
  queueScroll: $('queue-scroll'),
};

function toast(message, { type = 'info', action = null, timeout } = {}) {
  const node = el('div', `toast glass toast--${type}`);
  node.setAttribute('role', type === 'error' ? 'alert' : 'status');

  const body = el('div', 'toast__body');
  body.append(el('div', 'toast__text', message));

  const dismiss = () => {
    if (!node.isConnected || node.classList.contains('is-leaving')) return;
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 260);
  };

  if (action) {
    const button = el('button', 'toast__action', action.label);
    button.type = 'button';
    button.addEventListener('click', () => {
      dismiss();
      action.onClick();
    });
    body.append(button);
  }

  const close = el('button', 'toast__close');
  close.type = 'button';
  close.setAttribute('aria-label', 'Закрыть сообщение');
  close.append(icon('close'));
  close.addEventListener('click', dismiss);

  node.append(icon(type === 'error' ? 'alert' : 'check'), body, close);
  dom.toasts.append(node);

  while (dom.toasts.children.length > 4) dom.toasts.firstElementChild.remove();

  const delay = timeout ?? (action ? 12000 : type === 'error' ? 8000 : 4000);
  setTimeout(dismiss, delay);
}

let modalReturnFocus = null;

function openModal({ title, body, actions }) {
  $('modal-title').textContent = title;
  $('modal-body').replaceChildren(typeof body === 'string' ? el('p', '', body) : body);

  const buttons = actions.map((action) => {
    const kind = action.kind ? ` btn--${action.kind}` : '';
    const button = el('button', `btn${kind}`, action.label);
    button.type = 'button';
    button.addEventListener('click', () => {
      closeModal();
      action.onClick?.();
    });
    return button;
  });
  $('modal-actions').replaceChildren(...buttons);

  modalReturnFocus = document.activeElement;
  dom.modal.hidden = false;
  buttons[0]?.focus();
}

function closeModal() {
  if (dom.modal.hidden) return;
  dom.modal.hidden = true;
  modalReturnFocus?.focus?.();
  modalReturnFocus = null;
}

dom.modal.addEventListener('pointerdown', (event) => {
  if (event.target === dom.modal) closeModal();
});

dom.modal.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab') return;
  const focusable = [...dom.modal.querySelectorAll('button')];
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

function openMenu(x, y, items) {
  const nodes = items.map((item) => {
    if (!item) return document.createElement('hr');
    const button = el('button', item.danger ? 'is-danger' : '');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.append(icon(item.icon), el('span', '', item.label));
    button.addEventListener('click', () => {
      closeMenu();
      item.onClick();
    });
    return button;
  });

  dom.menu.replaceChildren(...nodes);
  dom.menu.hidden = false;

  const { width, height } = dom.menu.getBoundingClientRect();
  dom.menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
  dom.menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;
  dom.menu.querySelector('button')?.focus();
}

function closeMenu() {
  if (!dom.menu.hidden) dom.menu.hidden = true;
}

dom.menu.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const buttons = [...dom.menu.querySelectorAll('button')];
  const index = buttons.indexOf(document.activeElement);
  const step = event.key === 'ArrowDown' ? 1 : -1;
  buttons[(index + step + buttons.length) % buttons.length]?.focus();
});

document.addEventListener(
  'pointerdown',
  (event) => {
    if (!dom.menu.contains(event.target)) closeMenu();
  },
  true,
);
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);

document.addEventListener('contextmenu', (event) => {
  if (!event.target.closest?.('input[type="text"]')) event.preventDefault();
});

function createTrackRow() {
  const row = el('div', 'track-row');
  row.setAttribute('role', 'option');

  const num = el('span', 'track-num');
  const numText = el('span', 'track-num__text');
  const eq = el('span', 'eq');
  eq.setAttribute('aria-hidden', 'true');
  eq.append(el('i'), el('i'), el('i'));
  num.append(numText, eq);

  const title = el('span', 'track-title');
  const artist = el('span', 'track-artist');
  const album = el('span', 'track-album');

  const add = el('button', 'row-add');
  add.type = 'button';
  add.tabIndex = -1;
  add.title = 'Добавить в очередь';
  add.setAttribute('aria-label', 'Добавить в очередь');
  add.append(icon('plus'));

  const time = el('span', 'track-time');

  row.append(num, title, artist, album, add, time);
  row.cells = { numText, title, artist, album, time };
  return row;
}

function fillTrackRow(row, track, index) {
  const { numText, title, artist, album, time } = row.cells;
  numText.textContent = String(index + 1);
  title.textContent = track.title;
  title.title = track.title;
  artist.textContent = track.artist || UNKNOWN_ARTIST;
  album.textContent = track.album || '-';
  time.textContent = formatDuration(track.duration);

  const selected = track.path === selectedPath;
  row.classList.toggle('is-current', track.path === player.current?.path);
  row.classList.toggle('is-selected', selected);
  row.setAttribute('aria-selected', String(selected));
}

const trackList = new VirtualList(dom.trackList, {
  rowHeight: ROW_HEIGHT,
  createRow: createTrackRow,
  fillRow: fillTrackRow,
});

function renderLibrary() {
  if (uiSuspended) return;
  trackList.setItems(library.view);

  const total = library.size;
  const shown = library.view.length;
  $('library-count').textContent =
    total === 0
      ? ''
      : library.query
        ? `${formatCount(shown)} из ${formatCount(total)}`
        : `${formatCount(total)} ${tracksWord(total)}`;

  const empty = $('library-empty');
  empty.hidden = shown > 0;
  if (total === 0) {
    $('empty-title').textContent = 'Здесь пока тихо';
    $('empty-text').textContent =
      'Добавьте папку с музыкой, и SpaGlo соберёт библиотеку: mp3, flac, wav, ogg и m4a.';
    $('empty-actions').hidden = false;
  } else if (shown === 0) {
    $('empty-title').textContent = 'Ничего не найдено';
    $('empty-text').textContent = `По запросу «${dom.search.value.trim()}» треков нет. Проверьте написание или очистите поиск.`;
    $('empty-actions').hidden = true;
  }
  document.querySelector('.track-head').hidden = shown === 0;

  renderSortButtons();
}

function renderSortButtons() {
  for (const button of dom.sort.querySelectorAll('button')) {
    const active = button.dataset.sort === library.sortKey;
    button.setAttribute('aria-pressed', String(active));
    button.dataset.dir = active ? library.sortDir : '';

    const arrow = button.querySelector('.icon');
    if (active && !arrow) button.append(icon('arrow-up'));
    if (!active && arrow) arrow.remove();
    button.title = active
      ? `Порядок: ${library.sortDir === 'asc' ? 'по возрастанию' : 'по убыванию'}. Нажмите, чтобы изменить`
      : '';
  }
}

dom.sort.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-sort]');
  if (!button) return;
  const key = button.dataset.sort;

  let dir;
  if (key === library.sortKey) dir = library.sortDir === 'asc' ? 'desc' : 'asc';
  else dir = key === 'added' ? 'desc' : 'asc';

  library.setSort(key, dir);
  settings.set('sortKey', library.sortKey);
  settings.set('sortDir', library.sortDir);
  dom.trackList.scrollTop = 0;
  renderLibrary();
});

let searchTimer = 0;

function applySearch() {
  library.setQuery(dom.search.value);
  dom.searchClear.hidden = dom.search.value === '';
  dom.trackList.scrollTop = 0;
  renderLibrary();
}

dom.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(applySearch, 120);
});

function clearSearch() {
  clearTimeout(searchTimer);
  dom.search.value = '';
  applySearch();
}

dom.searchClear.addEventListener('click', () => {
  clearSearch();
  dom.search.focus();
});

function selectIndex(index, { scroll = false } = {}) {
  const track = library.view[index];
  if (!track) return;
  selectedPath = track.path;
  if (scroll) trackList.scrollToIndex(index);
  trackList.refresh();
}

function playFromLibrary(path) {
  player.playContext(library.visiblePaths(), path);
}

function addToQueue(track, { next = false } = {}) {
  player.enqueue([track.path], { next });
  toast(next ? `«${track.title}» сыграет следующим` : `«${track.title}» добавлен в очередь`);
}

function removeTracks(paths) {
  const targets = new Set(paths);
  const removed = library.remove((track) => targets.has(track.path));
  if (removed.size === 0) return;
  files = files.filter((file) => !removed.has(file));
  if (removed.has(selectedPath)) selectedPath = null;
  player.forget(removed);
  saveLibrary();
  renderLibrary();
  renderSettings();
}

dom.trackList.addEventListener('click', (event) => {
  const index = trackList.indexFromEvent(event);
  if (index < 0) return;
  if (event.target.closest('.row-add')) {
    addToQueue(library.view[index]);
    return;
  }
  selectIndex(index);
});

dom.trackList.addEventListener('dblclick', (event) => {
  const index = trackList.indexFromEvent(event);
  if (index < 0 || event.target.closest('.row-add')) return;
  playFromLibrary(library.view[index].path);
});

dom.trackList.addEventListener('contextmenu', (event) => {
  const index = trackList.indexFromEvent(event);
  if (index < 0) return;
  const track = library.view[index];
  selectIndex(index);

  openMenu(event.clientX, event.clientY, [
    { label: 'Воспроизвести', icon: 'play', onClick: () => playFromLibrary(track.path) },
    { label: 'Играть следующим', icon: 'next', onClick: () => addToQueue(track, { next: true }) },
    { label: 'Добавить в очередь', icon: 'queue', onClick: () => addToQueue(track) },
    { label: 'Добавить в плейлист…', icon: 'plus', onClick: () => addToPlaylistDialog([track.path]) },
    null,
    {
      label: 'Убрать из библиотеки',
      icon: 'trash',
      danger: true,
      onClick: () => {
        removeTracks([track.path]);
        toast(`«${track.title}» убран из библиотеки. Файл на диске не тронут`);
      },
    },
  ]);
});

dom.trackList.addEventListener('scroll', closeMenu, { passive: true });

dom.trackList.addEventListener('keydown', (event) => {
  const count = library.view.length;
  if (count === 0) return;

  const current = library.view.findIndex((track) => track.path === selectedPath);
  const page = Math.max(1, Math.floor(dom.trackList.clientHeight / ROW_HEIGHT) - 1);
  let target = null;

  switch (event.key) {
    case 'ArrowDown':
      target = current < 0 ? 0 : Math.min(count - 1, current + 1);
      break;
    case 'ArrowUp':
      target = current < 0 ? 0 : Math.max(0, current - 1);
      break;
    case 'PageDown':
      target = Math.min(count - 1, Math.max(0, current) + page);
      break;
    case 'PageUp':
      target = Math.max(0, Math.max(0, current) - page);
      break;
    case 'Home':
      target = 0;
      break;
    case 'End':
      target = count - 1;
      break;
    case 'Enter':
      if (current >= 0) {
        event.preventDefault();
        playFromLibrary(library.view[current].path);
      }
      return;
    default:
      return;
  }

  event.preventDefault();
  selectIndex(target, { scroll: true });
});

function saveLibrary() {
  libraryFile.set('folders', folders);
  libraryFile.set('files', files);
  libraryFile.set('tracks', library.serialize());
}

function setScanning(active) {
  scanning = active;
  dom.scan.hidden = !active;
  dom.scan.classList.add('is-indeterminate');
  dom.scanLabel.textContent = 'Поиск аудиофайлов…';
  dom.scanFill.style.width = '';
  for (const id of ['add-folder', 'add-files', 'empty-add-folder', 'empty-add-files', 'settings-add-folder']) {
    $(id).disabled = active;
  }
  renderSettings();
}

function onScanProgress({ done, total }) {
  if (!scanning || !total) return;
  dom.scan.classList.remove('is-indeterminate');
  dom.scanLabel.textContent = `Чтение тегов: ${formatCount(done)} из ${formatCount(total)}`;
  dom.scanFill.style.width = `${(done / total) * 100}%`;
}

function requireApp() {
  if (isTauri) return true;
  toast('Страница открыта в обычном браузере, а работать с файлами можно только в самом приложении SpaGlo. Откройте его как программу.', {
    type: 'error',
  });
  return false;
}

async function scan(paths, { rescan = false } = {}) {
  if (!requireApp() || paths.length === 0) return;
  if (scanning) {
    toast('Дождитесь окончания текущего сканирования');
    return;
  }

  setScanning(true);
  try {
    const result = await invoke('scan_paths', { paths });
    const good = result.filter((item) => !item.error);
    const bad = result.filter((item) => item.error);

    const { added, updated } = library.merge(good);

    for (const root of paths) {
      if (!bad.some((item) => samePath(item.path, root))) unavailableRoots.delete(root);
    }

    let removedCount = 0;
    if (rescan) {
      const found = new Set(good.map((item) => item.path));
      const removed = library.remove((track) => {
        if (found.has(track.path)) return false;
        const covered = paths.some((root) => samePath(root, track.path) || isInside(track.path, root));
        if (!covered) return false;
        return !bad.some((item) => isInside(track.path, item.path));
      });
      removedCount = removed.size;
      if (removedCount > 0) {
        files = files.filter((file) => !removed.has(file));
        if (removed.has(selectedPath)) selectedPath = null;
        player.forget(removed);
      }
    }

    saveLibrary();
    renderLibrary();
    reportScan({ added, updated, removedCount, bad, rescan, nothingFound: good.length === 0 });
  } catch (err) {
    toast(`Не удалось просканировать: ${errorText(err)}`, { type: 'error' });
  } finally {
    setScanning(false);
  }
}

function reportScan({ added, updated, removedCount, bad, rescan, nothingFound }) {
  if (nothingFound && bad.length === 0 && removedCount === 0) {
    toast('Музыка не найдена. SpaGlo ищет файлы mp3, flac, wav, ogg и m4a');
  } else {
    const parts = [];
    if (added > 0) parts.push(`добавлено: ${formatCount(added)}`);
    if (rescan && updated > 0) parts.push(`проверено: ${formatCount(updated)}`);
    if (removedCount > 0) parts.push(`убрано отсутствующих: ${formatCount(removedCount)}`);

    if (parts.length > 0) {
      const text = parts.join(', ');
      toast(`${text[0].toUpperCase()}${text.slice(1)}`);
    } else if (updated > 0) {
      toast('Эти треки уже есть в библиотеке');
    }
  }

  if (bad.length === 1) {
    toast(`${bad[0].path.split(/[\\/]/).pop()}: ${bad[0].error}`, { type: 'error' });
  } else if (bad.length > 1) {
    toast(`Пропущено с ошибками: ${formatCount(bad.length)}`, {
      type: 'error',
      action: { label: 'Показать список', onClick: () => showScanErrors(bad) },
    });
  }
}

function showScanErrors(bad) {
  const list = el('ul', 'error-list');
  for (const item of bad) {
    const row = el('li');
    row.append(el('div', 'error-list__path', item.path), el('div', 'error-list__reason', item.error));
    list.append(row);
  }
  openModal({
    title: `Не удалось прочитать: ${formatCount(bad.length)}`,
    body: list,
    actions: [{ label: 'Закрыть' }],
  });
}

async function pick(options) {
  try {
    const picked = await open(options);
    if (!picked) return [];
    return Array.isArray(picked) ? picked : [picked];
  } catch (err) {
    toast(`Не удалось открыть окно выбора: ${errorText(err)}`, { type: 'error' });
    return [];
  }
}

async function addFolders() {
  if (!requireApp() || scanning) return;
  const picked = await pick({ directory: true, multiple: true, recursive: true, title: 'Папки с музыкой' });
  if (picked.length === 0) return;

  for (const folder of picked) {
    if (!folders.some((known) => samePath(known, folder))) folders.push(folder);
  }
  saveLibrary();
  await scan(picked);
}

async function addFiles() {
  if (!requireApp() || scanning) return;
  const picked = await pick({
    multiple: true,
    title: 'Аудиофайлы',
    filters: [{ name: 'Аудио', extensions: AUDIO_EXTENSIONS }],
  });
  if (picked.length === 0) return;

  for (const file of picked) {
    const known = files.some((item) => samePath(item, file)) || folders.some((folder) => isInside(file, folder));
    if (!known) files.push(file);
  }
  saveLibrary();
  await scan(picked);
}

for (const id of ['add-folder', 'empty-add-folder', 'settings-add-folder']) {
  $(id).addEventListener('click', addFolders);
}
for (const id of ['add-files', 'empty-add-files']) {
  $(id).addEventListener('click', addFiles);
}

const coverCache = new Map();
let coverRequest = 0;

function renderNowPlaying() {
  if (uiSuspended) return;
  const track = player.current;
  const title = track ? track.title : 'Ничего не играет';
  const artist = track ? track.artist || UNKNOWN_ARTIST : '';

  $('player-title').textContent = title;
  $('player-title').title = track ? title : '';
  $('player-artist').textContent = track ? artist : '-';
}

async function updateCover() {
  const track = player.current;
  const request = ++coverRequest;
  if (uiSuspended) {
    updateMediaMetadata(track, null);
    return;
  }
  let url = null;

  if (track) {
    if (coverCache.has(track.path)) {
      url = coverCache.get(track.path);
    } else if (isTauri) {
      try {
        url = await invoke('get_cover', { path: track.path });
      } catch {
        url = null;
      }
      coverCache.set(track.path, url);
      if (coverCache.size > COVER_CACHE_LIMIT) coverCache.delete(coverCache.keys().next().value);
    }
  }
  if (request !== coverRequest) return;

  for (const id of ['cover-mini']) {
    const box = $(id);
    const img = box.querySelector('img');
    const placeholder = box.querySelector('.cover__placeholder');
    if (url) {
      img.src = url;
      img.hidden = false;
      img.style.animation = 'none';
      void img.offsetWidth;
      img.style.animation = '';
    } else {
      img.hidden = true;
      img.removeAttribute('src');
    }
    placeholder.toggleAttribute('hidden', Boolean(url));
  }

  updateMediaMetadata(track, url);
}

function startLibrary() {
  if (library.size === 0) {
    toast('Сначала добавьте музыку в библиотеку');
    return;
  }
  const paths = library.view.length > 0 ? library.visiblePaths() : library.tracks.map((track) => track.path);
  player.playContext(paths, null);
}

function togglePlay() {
  if (player.current) player.toggle();
  else startLibrary();
}

function playNext() {
  if (player.current || player.queue.length > 0) player.next();
  else startLibrary();
}

function playPrev() {
  if (player.current) player.prev();
}

$('btn-play').addEventListener('click', togglePlay);
$('btn-next').addEventListener('click', playNext);
$('btn-prev').addEventListener('click', playPrev);
$('btn-shuffle').addEventListener('click', () => player.setShuffle(!player.shuffle));
$('btn-repeat').addEventListener('click', () => player.cycleRepeat());
$('btn-mute').addEventListener('click', () => player.toggleMute());

function renderPlayState() {
  if (uiSuspended) return;
  const playing = player.playing;
  const label = playing ? 'Пауза' : 'Воспроизвести';
  $('btn-play-icon').setAttribute('href', playing ? '#i-pause' : '#i-play');
  $('btn-play').title = label;
  $('btn-play').setAttribute('aria-label', label);
  document.body.classList.toggle('is-playing', playing);

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = playing ? 'playing' : player.current ? 'paused' : 'none';
  }
}

function renderModes() {
  if (uiSuspended) return;
  const shuffle = $('btn-shuffle');
  shuffle.setAttribute('aria-pressed', String(player.shuffle));
  shuffle.title = player.shuffle ? 'Перемешивание включено' : 'Перемешать';

  const repeat = $('btn-repeat');
  repeat.setAttribute('aria-pressed', String(player.repeat !== 'off'));
  repeat.title = REPEAT_TITLES[player.repeat];
  $('btn-repeat-icon').setAttribute('href', player.repeat === 'one' ? '#i-repeat-one' : '#i-repeat');
}

function renderVolume() {
  if (uiSuspended) return;
  const silent = player.muted || player.volume === 0;
  dom.volume.value = String(Math.round((player.muted ? 0 : player.volume) * 100));
  paintRange(dom.volume);

  const label = silent ? 'Включить звук' : 'Выключить звук';
  $('btn-mute-icon').setAttribute('href', silent ? '#i-volume-mute' : '#i-volume');
  $('btn-mute').title = label;
  $('btn-mute').setAttribute('aria-label', label);
}

dom.volume.addEventListener('input', () => player.setVolume(Number(dom.volume.value) / 100));

document.querySelector('.player__side').addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    const base = player.muted ? 0 : player.volume;
    player.setVolume(base + (event.deltaY < 0 ? 0.05 : -0.05));
  },
  { passive: false },
);

function renderTime() {
  if (uiSuspended) return;
  const duration = player.duration;
  const hasTrack = Boolean(player.current);
  dom.seek.disabled = !hasTrack || duration <= 0;
  $('time-total').textContent = formatDuration(duration);

  if (seeking) return;
  const time = hasTrack ? player.currentTime : 0;
  dom.seek.value = duration > 0 ? String(Math.round((time / duration) * 1000)) : '0';
  paintRange(dom.seek);
  $('time-current').textContent = formatDuration(time);
  dom.seek.setAttribute('aria-valuetext', `${formatDuration(time)} из ${formatDuration(duration)}`);
}

const seekTarget = () => (Number(dom.seek.value) / 1000) * player.duration;

dom.seek.addEventListener('input', () => {
  seeking = true;
  paintRange(dom.seek);
  $('time-current').textContent = formatDuration(seekTarget());
});

dom.seek.addEventListener('change', () => {
  player.seek(seekTarget());
  seeking = false;
  renderTime();
});

dom.seek.addEventListener('blur', () => {
  seeking = false;
});

function queueItem(track, index) {
  const item = el('li', 'queue-item');
  item.dataset.index = String(index);
  item.tabIndex = 0;

  const grip = el('span', 'queue-item__grip');
  grip.title = 'Перетащите, чтобы изменить порядок';
  grip.append(icon('grip'));

  const text = el('div', 'queue-item__text');
  text.append(
    el('div', 'queue-item__title', track.title),
    el('div', 'queue-item__artist', track.artist || UNKNOWN_ARTIST),
  );

  const remove = el('button', 'queue-item__remove');
  remove.type = 'button';
  remove.title = 'Убрать из очереди';
  remove.setAttribute('aria-label', `Убрать «${track.title}» из очереди`);
  remove.append(icon('close'));

  item.append(grip, text, el('span', 'queue-item__time', formatDuration(track.duration)), remove);
  return item;
}

function renderQueue() {
  if (uiSuspended) return;
  const count = player.queue.length;

  const badge = $('queue-badge');
  badge.hidden = count === 0;
  badge.textContent = String(count);
  $('queue-count').textContent = count > 0 ? `${formatCount(count)} ${tracksWord(count)}` : '';
  $('queue-clear').disabled = count === 0;
  $('queue-save').disabled = count === 0 && !player.current;

  if (currentView !== 'queue') return;

  const now = $('queue-now');
  const track = player.current;
  if (track) {
    const eq = el('span', 'eq');
    eq.setAttribute('aria-hidden', 'true');
    eq.append(el('i'), el('i'), el('i'));
    const text = el('div', 'now-row__text');
    text.append(
      el('div', 'now-row__title', track.title),
      el('div', 'now-row__artist', track.artist || UNKNOWN_ARTIST),
    );
    now.replaceChildren(eq, text, el('span', 'now-row__time', formatDuration(track.duration)));
  } else {
    now.replaceChildren(el('span', 'hint', 'Ничего не играет'));
  }

  const items = [];
  player.queue.forEach((path, index) => {
    const queued = library.get(path);
    if (queued) items.push(queueItem(queued, index));
  });
  dom.queueList.replaceChildren(...items);
  $('queue-empty').hidden = count > 0;

  const upcoming = player.upcoming(UPNEXT_LIMIT);
  $('upnext-label').hidden = upcoming.length === 0;
  $('upnext-list').replaceChildren(
    ...upcoming.map((next) => {
      const row = el('li');
      row.dataset.path = next.path;
      row.title = 'Двойной щелчок - перейти к этому треку';
      row.append(
        el('span', 'upnext__title', next.title),
        el('span', 'upnext__artist', next.artist || UNKNOWN_ARTIST),
        el('span', 'upnext__time', formatDuration(next.duration)),
      );
      return row;
    }),
  );
}

$('queue-clear').addEventListener('click', () => player.clearQueue());

$('upnext-list').addEventListener('dblclick', (event) => {
  const row = event.target.closest('li[data-path]');
  if (row) player.jumpTo(row.dataset.path);
});

dom.queueList.addEventListener('click', (event) => {
  const item = event.target.closest('.queue-item');
  if (item && event.target.closest('.queue-item__remove')) {
    player.removeFromQueue(Number(item.dataset.index));
  }
});

dom.queueList.addEventListener('dblclick', (event) => {
  const item = event.target.closest('.queue-item');
  if (!item || event.target.closest('.queue-item__remove, .queue-item__grip')) return;
  player.playFromQueue(Number(item.dataset.index));
});

dom.queueList.addEventListener('keydown', (event) => {
  const item = event.target.closest('.queue-item');
  if (!item || event.target !== item) return;
  const index = Number(item.dataset.index);

  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault();
    const target = index + (event.key === 'ArrowUp' ? -1 : 1);
    if (target < 0 || target >= player.queue.length) return;
    player.moveInQueue(index, target);
    dom.queueList.children[target]?.focus();
  } else if (event.key === 'Delete') {
    event.preventDefault();
    player.removeFromQueue(index);
    (dom.queueList.children[index] ?? dom.queueList.lastElementChild)?.focus();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    player.playFromQueue(index);
  }
});

function makeSortable(listEl, scrollEl, onMove) {
  listEl.addEventListener('pointerdown', (event) => {
    const grip = event.target.closest('.queue-item__grip');
    if (!grip || event.button !== 0) return;
    event.preventDefault();

    const item = grip.closest('.queue-item');
    const items = [...listEl.children];
    const from = items.indexOf(item);
    if (from < 0) return;

    const step = items.length > 1 ? items[1].offsetTop - items[0].offsetTop : item.offsetHeight;
    const startY = event.clientY;
    const startScroll = scrollEl.scrollTop;
    let to = from;

    item.classList.add('is-dragging');
    listEl.classList.add('is-sorting');
    grip.setPointerCapture(event.pointerId);

    const onPointerMove = (move) => {
      const bounds = scrollEl.getBoundingClientRect();
      if (move.clientY < bounds.top + 36) scrollEl.scrollTop -= 10;
      else if (move.clientY > bounds.bottom - 36) scrollEl.scrollTop += 10;

      const raw = move.clientY - startY + (scrollEl.scrollTop - startScroll);
      const offset = Math.max(-from * step, Math.min((items.length - 1 - from) * step, raw));
      item.style.transform = `translateY(${offset}px)`;
      to = Math.max(0, Math.min(items.length - 1, Math.round(from + offset / step)));

      items.forEach((other, index) => {
        if (other === item) return;
        let shift = 0;
        if (from < to && index > from && index <= to) shift = -step;
        else if (from > to && index >= to && index < from) shift = step;
        other.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    };

    const finish = (commit) => {
      grip.removeEventListener('pointermove', onPointerMove);
      grip.removeEventListener('pointerup', onUp);
      grip.removeEventListener('pointercancel', onCancel);
      listEl.classList.remove('is-sorting');

      if (commit && to !== from) {
        onMove(from, to);
      } else {
        item.classList.remove('is-dragging');
        for (const other of items) other.style.transform = '';
      }
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);

    grip.addEventListener('pointermove', onPointerMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onCancel);
  });
}

makeSortable(dom.queueList, dom.queueScroll, (from, to) => player.moveInQueue(from, to));

function renderSettings() {
  if (uiSuspended) return;
  if (currentView !== 'settings') return;

  const rows = folders.map((folder) => {
    const row = el('li');
    const path = el('span', 'folder-path');
    path.title = folder;
    path.append(el('bdi', '', folder));
    row.append(icon('folder'), path);

    if (unavailableRoots.has(folder)) {
      row.append(el('span', 'folder-missing', 'недоступна'));
    } else {
      const count = library.tracks.reduce((sum, track) => sum + (isInside(track.path, folder) ? 1 : 0), 0);
      row.append(el('span', 'folder-count', `${formatCount(count)} ${tracksWord(count)}`));
    }

    const remove = el('button', 'queue-item__remove');
    remove.type = 'button';
    remove.title = 'Убрать папку из библиотеки';
    remove.setAttribute('aria-label', `Убрать папку ${folder} из библиотеки`);
    remove.append(icon('close'));
    remove.addEventListener('click', () => removeFolder(folder));
    row.append(remove);
    return row;
  });
  $('folder-list').replaceChildren(...rows);
  $('folder-empty').hidden = folders.length > 0;

  const totalSeconds = library.tracks.reduce((sum, track) => sum + track.duration, 0);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const length = hours > 0 ? `${formatCount(hours)} ч ${minutes} мин` : `${minutes} мин`;
  $('library-stats').textContent =
    library.size > 0
      ? `В библиотеке ${formatCount(library.size)} ${tracksWord(library.size)}, ${length} музыки.`
      : 'Библиотека пуста.';

  $('settings-rescan').disabled = scanning || folders.length + files.length === 0;
  $('settings-clear').disabled = scanning || (library.size === 0 && folders.length === 0);
  $('setting-media-keys').checked = Boolean(settings.get('mediaKeys'));
  renderUiControls();
  if (!$('usage-panel').firstChild) $('usage-panel').append(buildUsagePanel().root);
}

function removeFolder(folder) {
  folders = folders.filter((item) => item !== folder);
  unavailableRoots.delete(folder);

  const removed = library.remove(
    (track) =>
      isInside(track.path, folder) &&
      !folders.some((other) => isInside(track.path, other)) &&
      !files.some((file) => samePath(file, track.path)),
  );
  if (removed.has(selectedPath)) selectedPath = null;
  player.forget(removed);
  saveLibrary();
  renderLibrary();
  renderSettings();
  toast(`Папка убрана из библиотеки вместе с треками: ${formatCount(removed.size)}`);
}

$('settings-rescan').addEventListener('click', () => scan([...folders, ...files], { rescan: true }));

$('settings-clear').addEventListener('click', () => {
  openModal({
    title: 'Очистить библиотеку?',
    body: `SpaGlo забудет все папки и треки (${formatCount(library.size)}), очередь тоже очистится. Файлы на диске останутся на месте.`,
    actions: [
      { label: 'Отмена' },
      {
        label: 'Очистить',
        kind: 'danger',
        onClick: () => {
          const removed = library.remove(() => true);
          folders = [];
          files = [];
          unavailableRoots = new Set();
          selectedPath = null;
          player.forget(removed);
          player.clearQueue();
          saveLibrary();
          renderLibrary();
          renderSettings();
          toast('Библиотека очищена');
        },
      },
    ],
  });
});

$('setting-media-keys').addEventListener('change', (event) => {
  settings.set('mediaKeys', event.target.checked);
  setMediaKeys(event.target.checked);
});

const VIDEO_EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm'];
let wallpaperRunning = false;

function probeVideo(path) {
  return new Promise((resolve) => {
    const probe = document.createElement('video');
    const timer = setTimeout(() => finish(true), 8000);
    function finish(ok) {
      clearTimeout(timer);
      probe.removeAttribute('src');
      probe.load();
      resolve(ok);
    }
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => finish(true);
    probe.onerror = () => finish(false);
    probe.src = convertFileSrc(path);
  });
}

async function startWallpaper(path) {
  try {
    await invoke('wallpaper_start', { path });
  } catch (err) {
    toast(String(err), { type: 'error' });
    return false;
  }
  if (!(await probeVideo(path))) {
    await invoke('wallpaper_stop').catch(() => {});
    toast('Не удалось открыть видео: возможно, кодек не поддерживается. Подходят mp4 (H.264) и webm', {
      type: 'error',
    });
    return false;
  }
  wallpaperRunning = true;
  return true;
}

async function stopWallpaper() {
  try {
    await invoke('wallpaper_stop');
  } catch (err) {
    toast(String(err), { type: 'error' });
  }
  wallpaperRunning = false;
}

let wallpapers = [];
let wallpaperRender = 0;
let wallpaperFolders = [];
let wallpaperExcluded = [];
const wallpaperGrid = $('wallpaper-grid');

function saveWallpapers() {
  libraryFile.set('wallpapers', wallpapers);
  libraryFile.set('wallpaperFolders', wallpaperFolders);
  libraryFile.set('wallpaperExcluded', wallpaperExcluded);
}

async function syncWallpaperFolders() {
  let changed = false;
  for (const folder of wallpaperFolders) {
    let found = [];
    try {
      found = await invoke('wallpaper_scan_folder', { path: folder });
    } catch {
      continue;
    }
    for (const path of found) {
      if (!wallpapers.includes(path) && !wallpaperExcluded.includes(path)) {
        wallpapers.push(path);
        changed = true;
      }
    }
  }
  if (changed) saveWallpapers();
  return changed;
}

function renderWallpaperFolders() {
  const chips = wallpaperFolders.map((folder) => {
    const chip = el('span', 'wall-chip');
    const name = el('span', 'wall-chip__name', folder);
    name.title = folder;
    const remove = el('button', 'wall-chip__remove');
    remove.type = 'button';
    remove.dataset.folder = folder;
    remove.title = 'Перестать следить за папкой';
    remove.setAttribute('aria-label', `Убрать папку ${folder}`);
    remove.append(icon('close'));
    chip.append(icon('folder', 'icon--sm'), name, remove);
    return chip;
  });
  $('wallpaper-folders').replaceChildren(...chips);
}

async function removeWallpaperFolder(folder) {
  wallpaperFolders = wallpaperFolders.filter((item) => item !== folder);
  const gone = wallpapers.filter((path) => isInside(path, folder));
  wallpapers = wallpapers.filter((path) => !isInside(path, folder));
  wallpaperExcluded = wallpaperExcluded.filter((path) => !isInside(path, folder));
  saveWallpapers();
  if (gone.includes(settings.get('wallpaperPath'))) {
    await stopWallpaper();
    settings.set('wallpaperPath', null);
    settings.set('wallpaperOn', false);
  }
  toast(`Папка убрана вместе с видео: ${formatCount(gone.length)}`);
  renderWallpaper();
}

const fileNameOf = (path) => path.split(/[\\/]/).pop() ?? path;

function renderWallpaperState() {
  $('wallpaper-autopause').checked = settings.get('wallpaperAutopause') !== false;
  const active = settings.get('wallpaperPath');
  $('wallpaper-toggle').textContent = wallpaperRunning ? 'Выключить' : 'Включить';
  $('wallpaper-toggle').disabled = !isTauri || (!wallpaperRunning && !active);
  $('wallpaper-pick').disabled = !isTauri;
  for (const tile of wallpaperGrid.children) {
    tile.classList.toggle('is-active', wallpaperRunning && tile.dataset.path === active);
  }
}

function makeWallpaperTile(path, index = 0) {
  const tile = el('div', 'wall-tile');
  tile.style.setProperty('--i', String(Math.min(index, 12)));
  tile.dataset.path = path;
  tile.tabIndex = 0;
  tile.setAttribute('role', 'button');
  tile.title = path;

  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'none';
  video.playsInline = true;
  tile.append(video);

  const remove = el('button', 'wall-tile__remove');
  remove.type = 'button';
  remove.title = 'Убрать из списка';
  remove.setAttribute('aria-label', `Убрать ${fileNameOf(path)} из списка`);
  remove.append(icon('close'));

  tile.append(el('span', 'wall-tile__name', fileNameOf(path)), el('span', 'wall-tile__state', 'Играет'), remove);
  return tile;
}

async function renderWallpaper() {
  if (currentView !== 'wallpaper') return;
  const token = ++wallpaperRender;

  const load = $('wallpaper-load');
  renderWallpaperFolders();

  if (isTauri && wallpaperFolders.length > 0) {
    load.hidden = false;
    load.textContent = 'Поиск видео…';
    await syncWallpaperFolders();
    if (token !== wallpaperRender) return;
  }

  wallpaperGrid.replaceChildren(...wallpapers.map((path, index) => makeWallpaperTile(path, index)));
  $('wallpaper-empty').hidden = wallpapers.length > 0;
  renderWallpaperState();

  if (wallpapers.length === 0 || !isTauri) {
    load.hidden = true;
    return;
  }

  load.hidden = false;
  load.textContent = 'Загрузка…';

  let missing = [];
  try {
    missing = await invoke('wallpaper_allow', { paths: wallpapers });
  } catch {
    missing = [];
  }
  if (token !== wallpaperRender) return;

  const tiles = [...wallpaperGrid.children];
  let done = 0;
  const finish = () => {
    done += 1;
    if (token !== wallpaperRender) return;
    if (done >= tiles.length) load.hidden = true;
    else load.textContent = `Загрузка ${done} из ${tiles.length}`;
  };

  const queue = tiles.slice();
  const worker = async () => {
    while (queue.length > 0 && token === wallpaperRender) {
      const tile = queue.shift();
      const video = tile.querySelector('video');
      if (missing.includes(tile.dataset.path)) {
        tile.classList.add('is-missing');
        tile.querySelector('.wall-tile__state').textContent = 'Нет файла';
        finish();
        continue;
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 6000);
        const settle = () => {
          clearTimeout(timer);
          resolve();
        };
        video.onloadeddata = settle;
        video.onerror = () => {
          tile.classList.add('is-missing');
          tile.querySelector('.wall-tile__state').textContent = 'Не открывается';
          settle();
        };
        video.preload = 'auto';
        video.src = `${convertFileSrc(tile.dataset.path)}#t=0.5`;
      });
      finish();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

function unloadWallpaperTiles() {
  wallpaperRender += 1;
  for (const video of wallpaperGrid.querySelectorAll('video')) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  wallpaperGrid.replaceChildren();
  $('wallpaper-load').hidden = true;
}

async function activateWallpaper(path) {
  const ok = await startWallpaper(path);
  if (ok) settings.set('wallpaperPath', path);
  settings.set('wallpaperOn', ok);
  renderWallpaperState();
}

async function toggleWallpaper() {
  if (wallpaperRunning) {
    await stopWallpaper();
    settings.set('wallpaperOn', false);
  } else if (settings.get('wallpaperPath')) {
    await activateWallpaper(settings.get('wallpaperPath'));
    return;
  }
  renderWallpaperState();
}

async function removeWallpaper(path) {
  wallpapers = wallpapers.filter((item) => item !== path);
  if (wallpaperFolders.some((folder) => isInside(path, folder)) && !wallpaperExcluded.includes(path)) {
    wallpaperExcluded.push(path);
  }
  saveWallpapers();
  if (settings.get('wallpaperPath') === path) {
    await stopWallpaper();
    settings.set('wallpaperPath', null);
    settings.set('wallpaperOn', false);
  }
  renderWallpaper();
}

$('wallpaper-pick').addEventListener('click', async () => {
  if (!requireApp()) return;
  const picked = await pick({
    multiple: true,
    directory: false,
    title: 'Видео для обоев',
    filters: [{ name: 'Видео', extensions: VIDEO_EXTENSIONS }],
  });
  if (picked.length === 0) return;
  const fresh = picked.filter((path) => !wallpapers.includes(path));
  wallpapers = [...wallpapers, ...fresh];
  saveWallpapers();
  await renderWallpaper();
  if (fresh.length > 0 && !wallpaperRunning) await activateWallpaper(fresh[0]);
});

$('wallpaper-pick-folder').addEventListener('click', async () => {
  if (!requireApp()) return;
  const picked = await pick({ directory: true, multiple: true, title: 'Папки с видео для обоев' });
  const fresh = picked.filter((folder) => !wallpaperFolders.includes(folder));
  if (fresh.length === 0) return;
  const before = wallpapers.length;
  wallpaperFolders = [...wallpaperFolders, ...fresh];
  wallpaperExcluded = wallpaperExcluded.filter((path) => !fresh.some((folder) => isInside(path, folder)));
  saveWallpapers();
  await renderWallpaper();
  const added = wallpapers.length - before;
  toast(added > 0 ? `Из папки добавлено видео: ${formatCount(added)}` : 'В папке не нашлось видео (mp4, m4v, mov, webm)');
  if (added > 0 && !wallpaperRunning) await activateWallpaper(wallpapers[before]);
});

$('wallpaper-folders').addEventListener('click', (event) => {
  const button = event.target.closest('.wall-chip__remove');
  if (button) removeWallpaperFolder(button.dataset.folder);
});

$('wallpaper-toggle').addEventListener('click', toggleWallpaper);

$('wallpaper-autopause').addEventListener('change', (event) => {
  settings.set('wallpaperAutopause', event.target.checked);
  if (isTauri) invoke('wallpaper_set_autopause', { enabled: event.target.checked }).catch(() => {});
});

wallpaperGrid.addEventListener('click', (event) => {
  const tile = event.target.closest('.wall-tile');
  if (!tile) return;
  if (event.target.closest('.wall-tile__remove')) removeWallpaper(tile.dataset.path);
  else if (!tile.classList.contains('is-missing')) activateWallpaper(tile.dataset.path);
});

wallpaperGrid.addEventListener('keydown', (event) => {
  const tile = event.target.closest('.wall-tile');
  if (!tile || event.target !== tile) return;
  if (event.key === 'Enter' && !tile.classList.contains('is-missing')) {
    event.preventDefault();
    activateWallpaper(tile.dataset.path);
  } else if (event.key === 'Delete') {
    event.preventDefault();
    removeWallpaper(tile.dataset.path);
  }
});

let ui = { ...DEFAULT_UI };

function applyUi() {
  applyUiStyles(ui);
  if (isTauri) getCurrentWebview().setZoom(ui.zoom).catch(() => {});
}

function setUi(patch, { rerender = true } = {}) {
  ui = normalizeUi({ ...ui, ...patch });
  settings.set('ui', ui);
  applyUi();
  if (rerender) renderUiControls();
}

function swatchGroup(container, items, current, onPick, custom) {
  const own = el('label', 'swatch swatch--custom');
  own.title = 'Свой цвет';
  own.setAttribute('aria-pressed', String(current === 'custom'));
  own.style.setProperty('--swatch', custom.value);
  const input = document.createElement('input');
  input.type = 'color';
  input.value = custom.value;
  input.setAttribute('aria-label', 'Свой цвет');
  input.addEventListener('input', () => {
    own.style.setProperty('--swatch', input.value);
    custom.onInput(input.value);
    for (const sibling of container.children) sibling.setAttribute('aria-pressed', String(sibling === own));
  });
  input.addEventListener('change', () => custom.onCommit(input.value));
  own.append(input);

  container.replaceChildren(
    ...items.map((item) => {
      const button = el('button', 'swatch');
      button.type = 'button';
      button.style.setProperty('--swatch', item.value);
      button.title = item.name;
      button.setAttribute('aria-label', item.name);
      button.setAttribute('aria-pressed', String(item.id === current));
      button.addEventListener('click', () => onPick(item.id));
      return button;
    }),
    own,
  );
}

function segmentGroup(container, items, current, onPick) {
  container.replaceChildren(
    ...items.map((item) => {
      const button = el('button', '', item.label);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(item.id === current));
      button.addEventListener('click', () => onPick(item.id));
      return button;
    }),
  );
}

function renderUiControls() {
  swatchGroup($('ui-accent'), ACCENTS, ui.accent, (accent) => setUi({ accent }), {
    value: ui.accentCustom,
    onInput: (value) => setUi({ accent: 'custom', accentCustom: value }, { rerender: false }),
    onCommit: () => renderUiControls(),
  });
  swatchGroup($('ui-bg'), BACKGROUNDS, ui.bg, (bg) => setUi({ bg }), {
    value: ui.bgCustom,
    onInput: (value) => {
      setUi({ bg: 'custom', bgCustom: value }, { rerender: false });
      $('ui-bg-note').hidden = backgroundValue(ui) === ui.bgCustom;
    },
    onCommit: () => renderUiControls(),
  });
  $('ui-bg-note').hidden = ui.bg !== 'custom' || backgroundValue(ui) === ui.bgCustom;
  segmentGroup(
    $('ui-zoom'),
    ZOOMS.map((zoom) => ({ id: zoom, label: `${Math.round(zoom * 100)}%` })),
    ui.zoom,
    (zoom) => setUi({ zoom }),
  );
  segmentGroup(
    $('ui-radius'),
    Object.entries(RADII).map(([id, item]) => ({ id, label: item.name })),
    ui.radius,
    (radius) => setUi({ radius }),
  );
  $('ui-anim').checked = ui.anim;
  renderOnbAccent();
  $('setting-background').checked = Boolean(settings.get('background'));
}

$('ui-anim').addEventListener('change', (event) => setUi({ anim: event.target.checked }));
$('ui-reset').addEventListener('click', () => setUi({ ...DEFAULT_UI }));

async function applyBackgroundMode(enabled) {
  if (!isTauri) return;
  try {
    await invoke('set_background_mode', { enabled });
  } catch (err) {
    toast(`Не удалось включить фоновый режим: ${errorText(err)}`, { type: 'error' });
    settings.set('background', false);
    renderUiControls();
  }
}

$('setting-background').addEventListener('change', (event) => {
  settings.set('background', event.target.checked);
  applyBackgroundMode(event.target.checked);
});

const onbSteps = [
  { title: 'Добро пожаловать в SpaGlo', render: renderOnbIntro },
  { title: 'Как это работает', render: renderOnbHow },
  { title: 'Насколько он лёгкий', render: renderOnbUsage },
  { title: 'Быстрая настройка', render: renderOnbSetup },
];
let onbIndex = 0;

function onbList(items) {
  const list = el('ul', 'onb__list');
  for (const text of items) list.append(el('li', '', text));
  return list;
}

function renderOnbIntro(body) {
  body.append(
    el('p', 'onb__lead', 'SpaGlo - лёгкий плеер для музыки с вашего компьютера и видеообоев на рабочий стол.'),
    onbList([
      'Музыка: показывает всё из папок, которые вы выберете. Есть поиск, сортировка, очередь и плейлисты. Понимает mp3, flac, wav, ogg и m4a.',
      'Видеообои: ставите свои ролики на рабочий стол, и они играют под значками. Если рабочий стол закрыт окнами, видео само встаёт на паузу.',
      'Интернет и аккаунты не нужны. Файлы остаются на месте: плеер их только читает, ничего не копирует и не меняет.',
      'Окно можно закрыть в трей, музыка и обои будут играть дальше.',
    ]),
  );
}

function buildUsagePanel() {
  const rows = [
    { key: 'total', label: 'Всего у SpaGlo', note: 'Столько занимает всё приложение вместе' },
    { key: 'app', label: '- сама программа', note: 'Rust: файлы, теги, значок в трее, обои' },
    { key: 'web', label: '- окно (веб-дизайн)', note: 'WebView2: интерфейс и плеер, движок как в браузере Edge' },
  ];
  const root = el('div', 'usage');
  const grid = el('div', 'usage__grid');
  grid.append(el('span', 'usage__head'), el('span', 'usage__head', 'Память'), el('span', 'usage__head', 'Процессор'));
  const cells = {};
  for (const row of rows) {
    const label = el('span', 'usage__label');
    label.append(el('span', 'usage__name', row.label));
    if (row.note) label.append(el('span', 'usage__note', row.note));
    cells[row.key] = { memory: el('span', 'usage__value', '-'), cpu: el('span', 'usage__value', '-') };
    grid.append(label, cells[row.key].memory, cells[row.key].cpu);
    if (row.key === 'total') label.classList.add('is-total');
  }
  const summary = el('p', 'usage__summary');
  const detail = el('p', 'onb__detail');
  const again = el('button', 'btn', 'Измерить');
  again.type = 'button';
  root.append(grid, summary, detail, again);

  let run = 0;
  const fill = (cell, mb, cpu) => {
    cell.memory.textContent = mb === null ? '…' : `${Math.round(mb)} МБ`;
    cell.cpu.textContent = cpu === null ? '…' : `${cpu.toFixed(1)}%`;
  };
  const measure = async () => {
    const current = ++run;
    for (const row of rows) fill(cells[row.key], null, null);
    summary.textContent = '';
    detail.textContent = 'Измеряю, это займёт пару секунд…';
    again.disabled = true;
    try {
      const usage = await invoke('resource_usage');
      if (current !== run) return;
      fill(cells.total, usage.totalMb, usage.cpuTotalPercent);
      fill(cells.app, usage.appMb, usage.appCpuPercent);
      fill(cells.web, usage.webviewMb, usage.webviewCpuPercent);
      summary.textContent = `Весь SpaGlo занимает ${Math.round(usage.totalMb)} МБ: ${Math.round(usage.appMb)} МБ сама программа и ${Math.round(usage.webviewMb)} МБ окно с интерфейсом. Окно рисует встроенный движок, как в браузере Edge. Так устроены и многие другие приложения.`;
      detail.textContent = `Процессов: ${usage.processes}. Процессор указан в процентах от всего процессора, а это ${usage.cpuCorePercent.toFixed(1)}% одного ядра.`;
    } catch (err) {
      if (current !== run) return;
      for (const row of rows) cells[row.key].memory.textContent = cells[row.key].cpu.textContent = '-';
      detail.textContent = isTauri ? `Не удалось измерить: ${errorText(err)}` : 'Замер доступен только в самом приложении.';
    } finally {
      again.disabled = false;
    }
  };
  again.addEventListener('click', measure);
  return { root, measure, cancel: () => (run += 1) };
}

let onbUsage = null;

function renderOnbHow(body) {
  const part = (title, text) => {
    const box = el('div', 'how__box');
    box.append(el('span', 'how__title', title), el('span', 'how__text', text));
    return box;
  };
  const diagram = el('div', 'how');
  diagram.append(
    part('Сама программа (Rust)', 'Работает с файлами: ищет музыку, читает названия и обложки, хранит настройки, держит значок в трее и горячие клавиши. Весит совсем немного.'),
    part('Окно (WebView2)', 'Это то, что вы видите. Оно же и играет музыку: очередь, перемешивание и повтор работают в нём.'),
    part('Обои', 'Отдельное окно с видео, приклеенное к рабочему столу. Его создаёт и держит сама программа.'),
  );
  body.append(
    el('p', 'onb__lead', 'Приложение состоит из трёх частей.'),
    diagram,
    el('h2', 'onb__sub', 'Что будет, если спрятать окно в трей'),
    onbList([
      'Весь рисунок окна выключается: страница не рисуется, анимации стоят, память сжимается до минимума.',
      'Музыка и обои продолжают играть. Управлять ими можно медиаклавишами и из меню значка в трее.',
      'Когда вы открываете окно, оно за долю секунды собирается заново. На это время появляется надпись «Загрузка интерфейса».',
      'Разделы «Обои» и «Библиотека» тоже загружаются, только когда вы в них зашли, и выгружаются, когда вышли.',
    ]),
    el('h2', 'onb__sub', 'Где лежат ваши данные'),
    onbList(['Только у вас на компьютере, в папке с данными приложения. Ничего не уходит в интернет.']),
  );
}

function renderOnbUsage(body) {
  onbUsage = buildUsagePanel();
  body.append(
    el('p', 'onb__lead', 'Это живой замер, а не обещание. Цифры зависят от того, что сейчас играет.'),
    onbUsage.root,
    el('h2', 'onb__sub', 'Как это считается'),
    onbList([
      'Память: берём «приватный рабочий набор» процессов, те же числа показывает Диспетчер задач. Программа и окно считаются отдельно: в Диспетчере строка SpaGlo показывает только программу, а окно лежит в отдельных строках про WebView2.',
      'Процессор: смотрим, сколько времени процессы работали за 2 секунды. Проценты от всего процессора, как в Диспетчере задач.',
      'Нажмите «Измерить» после того, как включите музыку или обои, и сравните.',
    ]),
    el('h2', 'onb__sub', 'Как сделать ещё легче'),
    onbList([
      'Выключите «Анимации» в настройках.',
      'Оставьте паузу обоев, когда рабочий стол закрыт окнами.',
      'Для обоев берите ролики поменьше по разрешению.',
      'Включите фоновый режим: спрятанное окно почти ничего не ест.',
    ]),
  );
  onbUsage.measure();
}

function onbSwitch(title, note, checked, onChange) {
  const label = el('label', 'switch-row');
  const text = el('span', 'switch-row__text');
  text.append(el('span', 'switch-row__title', title), el('span', 'switch-row__note', note));
  const input = el('input', 'switch');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  label.append(text, input);
  return label;
}

function renderOnbSetup(body) {
  const folder = el('div', 'opt-row');
  const add = el('button', 'btn btn--accent', 'Добавить папку с музыкой');
  add.type = 'button';
  add.addEventListener('click', async () => {
    await addFolders();
    count.textContent = library.size > 0 ? `В библиотеке: ${formatCount(library.size)} ${tracksWord(library.size)}` : '';
  });
  const count = el('span', 'view-meta', library.size > 0 ? `В библиотеке: ${formatCount(library.size)} ${tracksWord(library.size)}` : '');
  folder.append(el('span', 'opt-row__title', 'Музыка'), el('span', 'onb__inline'));
  folder.lastChild.append(count, add);

  const accent = el('div', 'opt-row');
  const swatches = el('div', 'swatches');
  swatches.id = 'onb-accent';
  accent.append(el('span', 'opt-row__title', 'Цвет акцента'), swatches);

  body.append(
    el('p', 'onb__lead', 'Всё это можно поменять позже в настройках.'),
    folder,
    accent,
    onbSwitch('Анимации', 'Плавное появление разделов. Выключите ради минимальной нагрузки.', ui.anim, (anim) => setUi({ anim })),
    onbSwitch(
      'Работать в фоне',
      'Закрытие окна прячет SpaGlo в трей, музыка и обои продолжают играть.',
      Boolean(settings.get('background')),
      (enabled) => {
        settings.set('background', enabled);
        applyBackgroundMode(enabled);
      },
    ),
  );
  renderOnbAccent();
}

function renderOnbAccent() {
  const container = $('onb-accent');
  if (!container) return;
  swatchGroup(container, ACCENTS, ui.accent, (accent) => setUi({ accent }), {
    value: ui.accentCustom,
    onInput: (value) => setUi({ accent: 'custom', accentCustom: value }, { rerender: false }),
    onCommit: () => renderUiControls(),
  });
}

function renderOnboarding() {
  const step = onbSteps[onbIndex];
  $('onb-title').textContent = step.title;
  $('onb-dots').replaceChildren(
    ...onbSteps.map((_, index) => el('i', index === onbIndex ? 'is-active' : '')),
  );
  const body = $('onb-body');
  body.replaceChildren();
  onbUsage?.cancel();
  onbUsage = null;
  step.render(body);
  $('onb-back').hidden = onbIndex === 0;
  $('onb-skip').hidden = onbIndex === onbSteps.length - 1;
  $('onb-next').textContent = onbIndex === onbSteps.length - 1 ? 'Начать' : 'Далее';
  body.scrollTop = 0;
}

function openOnboarding() {
  onbIndex = 0;
  $('onb').hidden = false;
  renderOnboarding();
  $('onb-next').focus();
}

function closeOnboarding() {
  onbUsage?.cancel();
  $('onb').hidden = true;
  settings.set('onboarded', true);
}

$('onb-next').addEventListener('click', () => {
  if (onbIndex >= onbSteps.length - 1) closeOnboarding();
  else {
    onbIndex += 1;
    renderOnboarding();
  }
});
$('onb-back').addEventListener('click', () => {
  if (onbIndex > 0) {
    onbIndex -= 1;
    renderOnboarding();
  }
});
$('onb-skip').addEventListener('click', closeOnboarding);
$('onb-open').addEventListener('click', openOnboarding);

$('factory-reset').addEventListener('click', () => {
  openModal({
    title: 'Сбросить до заводских?',
    body: 'Будут удалены библиотека, плейлисты, список обоев и все настройки. Видеообои выключатся. Файлы на диске останутся на месте. Отменить это нельзя.',
    actions: [
      { label: 'Отмена' },
      {
        label: 'Сбросить',
        kind: 'danger',
        onClick: async () => {
          player.pause();
          if (isTauri) {
            await stopWallpaper();
            await invoke('set_background_mode', { enabled: false }).catch(() => {});
            await getCurrentWebview().setZoom(1).catch(() => {});
          }
          await Promise.all([settings.reset(), libraryFile.reset()]);
          location.reload();
        },
      },
    ],
  });
});

let resumeToken = 0;
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function suspendUi() {
  if (uiSuspended) return;
  uiSuspended = true;
  resumeToken += 1;
  document.documentElement.dataset.suspended = 'on';
  closeMenu();
  trackList.setItems([]);
  unloadWallpaperTiles();
  for (const list of [dom.queueList, $('upnext-list'), $('playlist-list'), $('playlist-nav'), dom.toasts]) {
    list.replaceChildren();
  }
  const cover = $('cover-mini').querySelector('img');
  cover.removeAttribute('src');
  cover.hidden = true;
  coverCache.clear();
}

async function resumeUi() {
  if (!uiSuspended) return;
  const token = ++resumeToken;
  const started = performance.now();
  document.documentElement.dataset.suspended = 'loading';
  await nextFrame();
  if (token !== resumeToken) return;

  uiSuspended = false;
  renderLibrary();
  renderNowPlaying();
  renderPlayState();
  renderModes();
  renderVolume();
  renderTime();
  renderQueue();
  renderPlaylistNav();
  showView(currentView);
  updateCover();

  const left = 350 - (performance.now() - started);
  if (left > 0) await pause(left);
  if (token !== resumeToken) return;
  delete document.documentElement.dataset.suspended;
  trackList.refresh();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) suspendUi();
  else resumeUi();
});

const playlists = new Playlists();
let currentPlaylistId = null;

function savePlaylists() {
  libraryFile.set('playlists', playlists.serialize());
}

function fileStem(path) {
  const name = path.split(/[\\/]/).pop() ?? path;
  return name.replace(/\.[^.]+$/, '');
}

function askName({ title, value = '', confirmLabel, onSubmit }) {
  const input = el('input', 'text-input');
  input.type = 'text';
  input.maxLength = 60;
  input.value = value;
  input.placeholder = 'Название плейлиста';
  input.setAttribute('aria-label', 'Название плейлиста');

  openModal({
    title,
    body: input,
    actions: [
      { label: 'Отмена' },
      { label: confirmLabel, kind: 'accent', onClick: () => onSubmit(cleanName(input.value) || 'Новый плейлист') },
    ],
  });

  input.focus();
  input.select();
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      $('modal-actions').lastElementChild.click();
    }
  });
}

function nextPlaylistName() {
  let n = playlists.list.length + 1;
  while (playlists.nameTaken(`Плейлист ${n}`)) n += 1;
  return `Плейлист ${n}`;
}

function createPlaylistDialog(paths = []) {
  askName({
    title: 'Новый плейлист',
    value: nextPlaylistName(),
    confirmLabel: 'Создать',
    onSubmit: (name) => {
      const playlist = playlists.create(name, paths);
      if (!playlist) return;
      savePlaylists();
      renderPlaylistNav();
      toast(
        paths.length > 0
          ? `Плейлист «${playlist.name}» создан, треков: ${formatCount(playlist.paths.length)}`
          : `Плейлист «${playlist.name}» создан`,
      );
      if (paths.length === 0) openPlaylist(playlist.id);
    },
  });
}

function addPathsToPlaylist(id, paths) {
  const playlist = playlists.get(id);
  if (!playlist) return;
  const added = playlists.add(id, paths);
  if (added > 0) {
    savePlaylists();
    renderPlaylistNav();
    renderPlaylist();
    toast(`В плейлист «${playlist.name}» добавлено: ${formatCount(added)}`);
  } else {
    toast(`Уже есть в плейлисте «${playlist.name}»`);
  }
}

function addToPlaylistDialog(paths, { exceptId = null } = {}) {
  const list = el('ul', 'choice-list');

  const newItem = el('li');
  const newButton = el('button');
  newButton.type = 'button';
  newButton.append(icon('plus'), el('span', '', 'Новый плейлист…'));
  newButton.addEventListener('click', () => {
    closeModal();
    createPlaylistDialog(paths);
  });
  newItem.append(newButton);
  list.append(newItem);

  for (const playlist of playlists.list) {
    if (playlist.id === exceptId) continue;
    const item = el('li');
    const button = el('button');
    button.type = 'button';
    button.append(
      icon('queue'),
      el('span', '', playlist.name),
      el('span', 'choice__count', formatCount(playlist.paths.length)),
    );
    button.addEventListener('click', () => {
      closeModal();
      addPathsToPlaylist(playlist.id, paths);
    });
    item.append(button);
    list.append(item);
  }

  openModal({ title: 'Добавить в плейлист', body: list, actions: [{ label: 'Отмена' }] });
  list.querySelector('button')?.focus();
}

function renderPlaylistNav() {
  const nodes = playlists.list.map((playlist) => {
    const item = el('li');
    const button = el('button', 'playlist-link');
    button.type = 'button';
    button.dataset.id = playlist.id;
    button.title = playlist.name;
    const active = currentView === 'playlist' && playlist.id === currentPlaylistId;
    button.classList.toggle('is-active', active);
    if (active) button.setAttribute('aria-current', 'page');
    button.append(
      icon('queue', 'icon--sm'),
      el('span', 'playlist-link__name', playlist.name),
      el('span', 'playlist-link__count', String(playlist.paths.length)),
    );
    item.append(button);
    return item;
  });
  $('playlist-nav').replaceChildren(...nodes);
  $('playlist-nav-empty').hidden = nodes.length > 0;
}

$('playlist-nav').addEventListener('click', (event) => {
  const button = event.target.closest('.playlist-link');
  if (button) openPlaylist(button.dataset.id);
});

$('playlist-new').addEventListener('click', () => createPlaylistDialog());

function openPlaylist(id) {
  if (!playlists.get(id)) return;
  currentPlaylistId = id;
  showView('playlist');
}

function playablePaths(playlist) {
  return playlist.paths.filter((path) => library.has(path));
}

function renderPlaylist() {
  if (uiSuspended) return;
  if (currentView !== 'playlist') return;
  const playlist = playlists.get(currentPlaylistId);
  if (!playlist) {
    showView('library');
    return;
  }

  $('playlist-heading').textContent = playlist.name;

  let total = 0;
  let available = 0;
  const items = playlist.paths.map((path, index) => {
    const track = library.get(path);
    if (track) {
      total += track.duration || 0;
      available += 1;
    }

    const item = el('li', 'queue-item playlist-item');
    item.dataset.index = String(index);
    item.tabIndex = 0;
    item.classList.toggle('is-current', Boolean(track) && player.current?.path === path);
    item.classList.toggle('is-missing', !track);

    const grip = el('span', 'queue-item__grip');
    grip.title = 'Перетащите, чтобы изменить порядок';
    grip.append(icon('grip'));

    const text = el('div', 'queue-item__text');
    text.append(
      el('div', 'queue-item__title', track ? track.title : fileStem(path)),
      el('div', 'queue-item__artist', track ? track.artist || UNKNOWN_ARTIST : 'Нет в библиотеке'),
    );

    const remove = el('button', 'queue-item__remove');
    remove.type = 'button';
    remove.title = 'Убрать из плейлиста';
    remove.setAttribute('aria-label', `Убрать «${track ? track.title : fileStem(path)}» из плейлиста`);
    remove.append(icon('close'));

    item.append(
      grip,
      el('span', 'playlist-item__index', String(index + 1)),
      text,
      el('span', 'queue-item__time', track ? formatDuration(track.duration) : '-'),
      remove,
    );
    return item;
  });
  $('playlist-list').replaceChildren(...items);

  const count = playlist.paths.length;
  const minutes = Math.round(total / 60);
  $('playlist-meta').textContent =
    count === 0
      ? ''
      : `${formatCount(count)} ${tracksWord(count)}${available > 0 ? `, ${formatCount(minutes)} мин` : ''}`;
  $('playlist-empty').hidden = count > 0;
  $('playlist-play').disabled = available === 0;
  $('playlist-shuffle').disabled = available === 0;
}

function playPlaylist({ shuffle = false, startPath = null } = {}) {
  const playlist = playlists.get(currentPlaylistId);
  if (!playlist) return;
  const paths = playablePaths(playlist);
  if (paths.length === 0) {
    toast('В плейлисте нет треков из библиотеки, которые можно сыграть', { type: 'error' });
    return;
  }
  if (shuffle) player.setShuffle(true);
  player.playContext(paths, startPath);
}

$('playlist-play').addEventListener('click', () => playPlaylist());
$('playlist-shuffle').addEventListener('click', () => playPlaylist({ shuffle: true }));

$('playlist-rename').addEventListener('click', () => {
  const playlist = playlists.get(currentPlaylistId);
  if (!playlist) return;
  askName({
    title: 'Переименовать плейлист',
    value: playlist.name,
    confirmLabel: 'Сохранить',
    onSubmit: (name) => {
      playlists.rename(playlist.id, name);
      savePlaylists();
      renderPlaylistNav();
      renderPlaylist();
    },
  });
});

$('playlist-delete').addEventListener('click', () => {
  const playlist = playlists.get(currentPlaylistId);
  if (!playlist) return;
  openModal({
    title: 'Удалить плейлист?',
    body: `Плейлист «${playlist.name}» будет удалён. Сами треки останутся в библиотеке и на диске.`,
    actions: [
      { label: 'Отмена' },
      {
        label: 'Удалить',
        kind: 'danger',
        onClick: () => {
          playlists.remove(playlist.id);
          currentPlaylistId = null;
          savePlaylists();
          showView('library');
          toast(`Плейлист «${playlist.name}» удалён`);
        },
      },
    ],
  });
});

const playlistList = $('playlist-list');

function removeFromPlaylist(index) {
  if (playlists.removeAt(currentPlaylistId, index) === null) return;
  savePlaylists();
  renderPlaylistNav();
  renderPlaylist();
}

playlistList.addEventListener('click', (event) => {
  const item = event.target.closest('.playlist-item');
  if (item && event.target.closest('.queue-item__remove')) removeFromPlaylist(Number(item.dataset.index));
});

playlistList.addEventListener('dblclick', (event) => {
  const item = event.target.closest('.playlist-item');
  if (!item || event.target.closest('.queue-item__remove, .queue-item__grip')) return;
  const playlist = playlists.get(currentPlaylistId);
  const path = playlist?.paths[Number(item.dataset.index)];
  if (path && library.has(path)) playPlaylist({ startPath: path });
});

playlistList.addEventListener('contextmenu', (event) => {
  const item = event.target.closest('.playlist-item');
  if (!item) return;
  const index = Number(item.dataset.index);
  const playlist = playlists.get(currentPlaylistId);
  const path = playlist?.paths[index];
  if (!path) return;
  const track = library.get(path);

  const menu = [];
  if (track) {
    menu.push(
      { label: 'Воспроизвести', icon: 'play', onClick: () => playPlaylist({ startPath: path }) },
      { label: 'Играть следующим', icon: 'next', onClick: () => addToQueue(track, { next: true }) },
      { label: 'Добавить в очередь', icon: 'queue', onClick: () => addToQueue(track) },
      { label: 'Добавить в другой плейлист…', icon: 'plus', onClick: () => addToPlaylistDialog([path], { exceptId: playlist.id }) },
      null,
    );
  }
  menu.push({ label: 'Убрать из плейлиста', icon: 'trash', danger: true, onClick: () => removeFromPlaylist(index) });
  openMenu(event.clientX, event.clientY, menu);
});

playlistList.addEventListener('keydown', (event) => {
  const item = event.target.closest('.playlist-item');
  if (!item || event.target !== item) return;
  const index = Number(item.dataset.index);
  const playlist = playlists.get(currentPlaylistId);
  if (!playlist) return;

  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault();
    const target = index + (event.key === 'ArrowUp' ? -1 : 1);
    if (!playlists.move(playlist.id, index, target)) return;
    savePlaylists();
    renderPlaylist();
    playlistList.children[target]?.focus();
  } else if (event.key === 'Delete') {
    event.preventDefault();
    removeFromPlaylist(index);
    (playlistList.children[index] ?? playlistList.lastElementChild)?.focus();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const path = playlist.paths[index];
    if (path && library.has(path)) playPlaylist({ startPath: path });
  }
});

makeSortable(playlistList, $('playlist-scroll'), (from, to) => {
  if (playlists.move(currentPlaylistId, from, to)) savePlaylists();
  renderPlaylist();
});

$('queue-save').addEventListener('click', () => {
  const paths = [...new Set([player.current?.path, ...player.queue].filter(Boolean))];
  if (paths.length === 0) return;
  createPlaylistDialog(paths);
});

function showView(name) {
  currentView = name;
  for (const view of document.querySelectorAll('.view')) {
    view.hidden = view.id !== `view-${name}`;
  }
  for (const button of document.querySelectorAll('.nav-item')) {
    const active = button.dataset.view === name;
    button.classList.toggle('is-active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  closeMenu();

  renderPlaylistNav();
  if (name === 'queue') renderQueue();
  if (name === 'settings') renderSettings();
  if (name === 'wallpaper') renderWallpaper();
  else unloadWallpaperTiles();
  if (name === 'playlist') renderPlaylist();
}

for (const button of document.querySelectorAll('.nav-item')) {
  button.addEventListener('click', () => showView(button.dataset.view));
}

let lastMediaCommand = { group: '', at: 0 };

function mediaCommand(name) {
  const group = name === 'next' || name === 'prev' ? name : 'playpause';
  const now = performance.now();
  if (group === lastMediaCommand.group && now - lastMediaCommand.at < 300) return;
  lastMediaCommand = { group, at: now };

  if (name === 'toggle') togglePlay();
  else if (name === 'play') {
    if (player.current) player.play();
    else startLibrary();
  } else if (name === 'pause') player.pause();
  else if (name === 'next') playNext();
  else if (name === 'prev') playPrev();
}

const GLOBAL_MEDIA_KEYS = {
  MediaPlayPause: 'toggle',
  MediaTrackNext: 'next',
  MediaTrackPrevious: 'prev',
};

async function setMediaKeys(enabled) {
  if (!isTauri) return;
  const failed = [];

  for (const [key, command] of Object.entries(GLOBAL_MEDIA_KEYS)) {
    try {
      if (await isRegistered(key)) await unregister(key);
      if (enabled) {
        await register(key, (event) => {
          if (event.state === 'Pressed') mediaCommand(command);
        });
      }
    } catch (err) {
      console.warn(`Медиаклавиша ${key}:`, err);
      failed.push(key);
    }
  }

  if (enabled && failed.length > 0) {
    toast(
      'Не удалось занять медиаклавиши: вероятно, их использует другое приложение. Пока окно SpaGlo активно, клавиши всё равно работают.',
      { type: 'error' },
    );
  }
}

function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const handlers = {
    play: () => mediaCommand('play'),
    pause: () => mediaCommand('pause'),
    previoustrack: () => mediaCommand('prev'),
    nexttrack: () => mediaCommand('next'),
    stop: () => player.pause(),
    seekto: (details) => {
      if (typeof details.seekTime === 'number') player.seek(details.seekTime);
    },
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
    }
  }
}

function updateMediaMetadata(track, coverUrl) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = track
    ? new MediaMetadata({
        title: track.title,
        artist: track.artist || UNKNOWN_ARTIST,
        album: track.album || '',
        artwork: coverUrl ? [{ src: coverUrl }] : [],
      })
    : null;
}

function updateMediaPosition() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  const duration = player.duration;
  if (!player.current || duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration,
      position: Math.min(player.currentTime, duration),
      playbackRate: 1,
    });
  } catch {
  }
}

let lastQueueSaved = '';
let positionSavedAt = 0;

const savePosition = () => {
  positionSavedAt = performance.now();
  settings.set('lastPosition', Math.floor(player.currentTime));
};

player.addEventListener('trackchange', () => {
  renderNowPlaying();
  renderTime();
  if (!uiSuspended) trackList.refresh();
  renderPlaylist();
  updateCover();
  settings.set('lastPath', player.current?.path ?? null);
  savePosition();
});

player.addEventListener('state', () => {
  renderPlayState();
  if (!player.playing && player.current) savePosition();
});

player.addEventListener('time', () => {
  renderTime();
  updateMediaPosition();
  if (player.current && performance.now() - positionSavedAt > 5000) savePosition();
});

player.addEventListener('queuechange', () => {
  renderQueue();
  const key = player.queue.join('\n');
  if (key !== lastQueueSaved) {
    lastQueueSaved = key;
    settings.set('queue', player.queue.slice());
  }
});

player.addEventListener('modechange', () => {
  renderModes();
  settings.set('shuffle', player.shuffle);
  settings.set('repeat', player.repeat);
});

player.addEventListener('volumechange', () => {
  renderVolume();
  settings.set('volume', player.volume);
  settings.set('muted', player.muted);
});

player.addEventListener('blocked', () => {
  toast('WebView не дал сам включить звук. Нажмите кнопку воспроизведения в окне SpaGlo');
});

player.addEventListener('errorstop', () => {
  toast('Воспроизведение остановлено: несколько треков подряд не открылись. Проверьте, на месте ли папки с музыкой', {
    type: 'error',
  });
});

const retriedPaths = new Set();

player.addEventListener('trackerror', async (event) => {
  const { track, wasPlaying } = event.detail;
  let reason = 'не удалось воспроизвести файл';

  if (isTauri) {
    try {
      const unavailable = await invoke('restore_access', { paths: [...folders, ...files] });
      unavailableRoots = new Set(unavailable);

      const [info] = await invoke('scan_paths', { paths: [track.path] });
      if (info?.error) {
        reason = info.error;
      } else if (!retriedPaths.has(track.path)) {
        retriedPaths.add(track.path);
        if (player.current === track) player.retry();
        return;
      } else {
        reason = 'WebView2 не может его проиграть: скорее всего, кодек не поддерживается';
      }
    } catch (err) {
      reason = errorText(err);
    }
  }

  if (player.current !== track) return;

  toast(`«${track.title}»: ${reason}`, {
    type: 'error',
    action: {
      label: 'Убрать из библиотеки',
      onClick: () => removeTracks([track.path]),
    },
  });

  if (wasPlaying) player.skipAfterError();
  else player.unload();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!dom.menu.hidden) closeMenu();
    else if (!dom.modal.hidden) closeModal();
    else if (document.activeElement === dom.search && dom.search.value) clearSearch();
    return;
  }
  if (!dom.modal.hidden) return;

  if (event.ctrlKey && event.code === 'KeyF') {
    event.preventDefault();
    showView('library');
    dom.search.focus();
    dom.search.select();
    return;
  }

  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input[type="text"]')) return;

  if (event.code === 'Space' && !target?.closest('button, input, .menu')) {
    event.preventDefault();
    togglePlay();
  } else if (event.ctrlKey && event.code === 'ArrowRight') {
    event.preventDefault();
    playNext();
  } else if (event.ctrlKey && event.code === 'ArrowLeft') {
    event.preventDefault();
    playPrev();
  }
});

async function boot() {
  try {
    await initStore();
  } catch (err) {
    toast(`Не удалось прочитать сохранённые данные: ${errorText(err)}. Запускаемся с настройками по умолчанию`, {
      type: 'error',
    });
  }
  const reportSaveError = () => toast('Не удалось сохранить данные на диск', { type: 'error' });
  settings.onError = reportSaveError;
  libraryFile.onError = reportSaveError;

  if (isTauri) {
    getVersion()
      .then((version) => {
        $('app-version').textContent = `Версия ${version} beta`;
      })
      .catch(() => {});
  }

  ui = normalizeUi(settings.get('ui'));
  applyUi();
  if (settings.get('background')) applyBackgroundMode(true);
  if (isTauri) invoke('wallpaper_set_autopause', { enabled: settings.get('wallpaperAutopause') !== false }).catch(() => {});

  const asList = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
  folders = asList(libraryFile.get('folders'));
  files = asList(libraryFile.get('files'));
  library.setTracks(libraryFile.get('tracks'));
  library.setSort(settings.get('sortKey'), settings.get('sortDir'));
  playlists.load(libraryFile.get('playlists'));
  wallpapers = asList(libraryFile.get('wallpapers'));
  wallpaperFolders = asList(libraryFile.get('wallpaperFolders'));
  wallpaperExcluded = asList(libraryFile.get('wallpaperExcluded'));
  const activeWallpaper = settings.get('wallpaperPath');
  if (typeof activeWallpaper === 'string' && !wallpapers.includes(activeWallpaper)) {
    wallpapers.push(activeWallpaper);
    saveWallpapers();
  }
  renderPlaylistNav();

  if (isTauri && folders.length + files.length > 0) {
    try {
      unavailableRoots = new Set(await invoke('restore_access', { paths: [...folders, ...files] }));
      const missingFolders = folders.filter((folder) => unavailableRoots.has(folder));
      if (missingFolders.length > 0) {
        toast(
          `Недоступно папок: ${missingFolders.length}. Их треки не будут играть, пока папки не появятся. Подробности в настройках`,
          { type: 'error' },
        );
      }
    } catch (err) {
      toast(`Не удалось открыть доступ к папкам библиотеки: ${errorText(err)}`, { type: 'error' });
    }
  }

  const volume = Number(settings.get('volume'));
  const savedMuted = Boolean(settings.get('muted'));
  const savedShuffle = Boolean(settings.get('shuffle'));
  const savedRepeat = settings.get('repeat');
  const savedQueue = asList(settings.get('queue'));

  player.volume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0.8;
  player.repeat =REPEAT_TITLES[savedRepeat] ? savedRepeat : 'off';
  player.setMuted(savedMuted);
  player.setShuffle(savedShuffle);

  lastQueueSaved = savedQueue.join('\n');
  player.setQueue(savedQueue);

  renderLibrary();
  renderNowPlaying();
  renderPlayState();
  renderModes();
  renderVolume();
  renderTime();
  renderQueue();

  const lastPath = settings.get('lastPath');
  if (typeof lastPath === 'string' && library.has(lastPath)) {
    const position = Number(settings.get('lastPosition')) || 0;
    player.restore(library.visiblePaths(), lastPath, position);
    const index = library.view.findIndex((track) => track.path === lastPath);
    if (index >= 0) trackList.scrollToIndex(index, { center: true });
  }

  if (!settings.get('onboarded') && library.size === 0 && folders.length === 0 && files.length === 0) {
    openOnboarding();
  }

  setupMediaSession();
  if (isTauri) {
    await listen('scan-progress', (event) => onScanProgress(event.payload));
    await listen('tray-command', (event) => {
      if (event.payload === 'toggle') togglePlay();
      else if (event.payload === 'next') playNext();
      else if (event.payload === 'prev') playPrev();
    });
    if (settings.get('mediaKeys')) await setMediaKeys(true);

    const wallpaperPath = settings.get('wallpaperPath');
    if (settings.get('wallpaperOn') && wallpaperPath && !(await startWallpaper(wallpaperPath))) {
      settings.set('wallpaperOn', false);
    }
  }
}

window.addEventListener('beforeunload', () => {
  if (player.current) settings.set('lastPosition', Math.floor(player.currentTime));
  flushStore();
});

boot().catch((err) => {
  console.error(err);
  toast(`Ошибка запуска: ${errorText(err)}`, { type: 'error' });
});
