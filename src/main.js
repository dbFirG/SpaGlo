import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getVersion } from '@tauri-apps/api/app';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open } from '@tauri-apps/plugin-dialog';

import { Library, VirtualList, formatDuration, plural } from './library.js';
import { NativePlayer } from './engine-player.js';
import { Player } from './player.js';
import { playVoice, setVoiceEnabled } from './voice.js';
import { CHOICES, NAV_ITEMS, TOGGLES, applyLayout, normalizeLayout } from './layout.js';
import { BIND_ACTIONS, bindOf, comboFromEvent, findConflict, formatCombo, matchesBind, normalizeBinds } from './binds.js';
import {
  ACCENTS,
  BACKGROUNDS,
  DEFAULT_UI,
  RADII,
  GLASS_STYLES, ZOOMS,
  accentValue,
  applyUiStyles,
  backgroundValue,
  applyColors,
  normalizeUi,
  tintFromColor,
} from './appearance.js';
import { Playlists, cleanName } from './playlists.js';
import { flushStore, initStore, isTauri, libraryFile, settings } from './store.js';

const AUDIO_EXTENSIONS = ['mp3', 'flac', 'wav', 'ogg', 'm4a'];
let ROW_HEIGHT = 46;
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
const player = isTauri
  ? new NativePlayer({ resolve: (path) => library.get(path) })
  : new Player({
      resolve: (path) => library.get(path),
      toSrc: (path) => path,
    });

let folders = [];
let files = [];
let unavailableRoots = new Set();
let selectedPath = null;
let bindOverrides = {};
const isBind = (event, id, options) => settings.get('bindsOn') !== false && matchesBind(event, id, bindOverrides, options);
let selectedSet = new Set();
let anchorPath = null;
let currentView = 'library';
let settingsUsage = null;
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

function toast(message, { type = 'info', action = null, timeout, voice = null } = {}) {
  if (voice) playVoice(voice);
  else if (type === 'error') playVoice('error');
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

  const selected = selectedSet.size > 0 ? selectedSet.has(track.path) : track.path === selectedPath;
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
  if (selectedSet.size > 0) {
    const present = new Set(library.view.map((track) => track.path));
    for (const path of [...selectedSet]) if (!present.has(path)) selectedSet.delete(path);
    renderSelectionBar();
  }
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
      'Добавьте папку с музыкой. Подойдут mp3, flac, wav, ogg и m4a.';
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

function renderSelectionBar() {
  const count = selectedSet.size;
  $('sel-bar').hidden = count < 2;
  if (count >= 2) $('sel-count').textContent = `Выбрано: ${formatCount(count)} ${tracksWord(count)}`;
}

function setSelection(paths, { cursor, anchor } = {}) {
  selectedSet = new Set(paths);
  if (cursor !== undefined) selectedPath = cursor;
  if (anchor !== undefined) anchorPath = anchor;
  trackList.refresh();
  renderSelectionBar();
}

function selectedTracks() {
  return library.view.filter((track) => selectedSet.has(track.path));
}

function selectIndex(index, { scroll = false, extend = false } = {}) {
  const track = library.view[index];
  if (!track) return;
  if (extend) {
    const from = library.view.findIndex((item) => item.path === anchorPath);
    const start = from < 0 ? index : from;
    const [low, high] = start < index ? [start, index] : [index, start];
    setSelection(
      library.view.slice(low, high + 1).map((item) => item.path),
      { cursor: track.path },
    );
  } else {
    setSelection([track.path], { cursor: track.path, anchor: track.path });
  }
  if (scroll) trackList.scrollToIndex(index);
}

function addManyToQueue(tracks, { next = false } = {}) {
  if (tracks.length === 0) return;
  player.enqueue(
    tracks.map((track) => track.path),
    { next },
  );
  toast(
    next
      ? `Сыграют следующими: ${formatCount(tracks.length)} ${tracksWord(tracks.length)}`
      : `В очередь добавлено: ${formatCount(tracks.length)} ${tracksWord(tracks.length)}`,
  );
}

function removeMany(tracks) {
  const paths = tracks.map((track) => track.path);
  removeTracks(paths);
  toast(`Убрано из библиотеки: ${formatCount(paths.length)} ${tracksWord(paths.length)}. Файлы на диске не тронуты`);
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
  for (const path of removed) selectedSet.delete(path);
  renderSelectionBar();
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
  if (event.shiftKey) {
    selectIndex(index, { extend: true });
  } else if (event.ctrlKey || event.metaKey) {
    const path = library.view[index].path;
    const next = new Set(selectedSet.size > 0 ? selectedSet : selectedPath ? [selectedPath] : []);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setSelection([...next], { cursor: path, anchor: path });
  } else {
    selectIndex(index);
  }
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
  if (!selectedSet.has(track.path)) selectIndex(index);

  if (selectedSet.size > 1) {
    const tracks = selectedTracks();
    openMenu(event.clientX, event.clientY, [
      { label: `Играть следующими (${tracks.length})`, icon: 'next', onClick: () => addManyToQueue(tracks, { next: true }) },
      { label: `Добавить в очередь (${tracks.length})`, icon: 'queue', onClick: () => addManyToQueue(tracks) },
      { label: `Добавить в плейлист… (${tracks.length})`, icon: 'plus', onClick: () => addToPlaylistDialog(tracks.map((item) => item.path)) },
      null,
      { label: `Убрать из библиотеки (${tracks.length})`, icon: 'trash', danger: true, onClick: () => removeMany(tracks) },
    ]);
    return;
  }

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

$('sel-queue').addEventListener('click', () => addManyToQueue(selectedTracks()));
$('sel-next').addEventListener('click', () => addManyToQueue(selectedTracks(), { next: true }));
$('sel-playlist').addEventListener('click', () => addToPlaylistDialog(selectedTracks().map((track) => track.path)));
$('sel-remove').addEventListener('click', () => removeMany(selectedTracks()));
$('sel-clear').addEventListener('click', () => setSelection(selectedPath ? [selectedPath] : []));

dom.trackList.addEventListener('keydown', (event) => {
  const count = library.view.length;
  if (count === 0) return;

  if (isBind(event, 'list-all')) {
    event.preventDefault();
    setSelection(
      library.view.map((track) => track.path),
      { cursor: selectedPath, anchor: library.view[0].path },
    );
    return;
  }
  if (isBind(event, 'list-clear') && selectedSet.size > 1) {
    event.preventDefault();
    setSelection(selectedPath ? [selectedPath] : []);
    return;
  }

  const current = library.view.findIndex((track) => track.path === selectedPath);
  const page = Math.max(1, Math.floor(dom.trackList.clientHeight / ROW_HEIGHT) - 1);
  let target = null;

  const hit = (id) => isBind(event, id, { ignoreShift: true });
  if (hit('list-down')) target = current < 0 ? 0 : Math.min(count - 1, current + 1);
  else if (hit('list-up')) target = current < 0 ? 0 : Math.max(0, current - 1);
  else if (hit('list-pagedown')) target = Math.min(count - 1, Math.max(0, current) + page);
  else if (hit('list-pageup')) target = Math.max(0, Math.max(0, current) - page);
  else if (hit('list-home')) target = 0;
  else if (hit('list-end')) target = count - 1;
  else if (hit('list-play')) {
    if (current >= 0) {
      event.preventDefault();
      playFromLibrary(library.view[current].path);
    }
    return;
  } else return;

  event.preventDefault();
  selectIndex(target, { scroll: true, extend: event.shiftKey });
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
  for (const id of ['empty-add-folder', 'empty-add-files', 'settings-add-folder', 'settings-add-files']) {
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

for (const id of ['empty-add-folder', 'settings-add-folder']) {
  $(id).addEventListener('click', addFolders);
}
for (const id of ['settings-add-files', 'empty-add-files']) {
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

  currentCoverUrl = url;
  refreshTint();
}

function startLibrary() {
  if (library.size === 0) {
    toast('Сначала добавьте музыку в библиотеку', { voice: 'add-music' });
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

  if (isBind(event, 'move-up') || isBind(event, 'move-down')) {
    event.preventDefault();
    const target = index + (isBind(event, 'move-up') ? -1 : 1);
    if (target < 0 || target >= player.queue.length) return;
    player.moveInQueue(index, target);
    dom.queueList.children[target]?.focus();
  } else if (isBind(event, 'item-remove')) {
    event.preventDefault();
    player.removeFromQueue(index);
    (dom.queueList.children[index] ?? dom.queueList.lastElementChild)?.focus();
  } else if (isBind(event, 'item-play')) {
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
  renderWallpaperState();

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
  renderUiControls();
  if (!settingsUsage) {
    settingsUsage = buildUsagePanel();
    $('usage-panel').append(settingsUsage.root);
  }
  if (settingsUsage.age() > 8000) settingsUsage.measure();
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
    body: `SpaGlo забудет все папки и треки (${formatCount(library.size)}), очередь тоже сбросится. Файлы на диске останутся.`,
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
  $('wallpaper-toggle').checked = wallpaperRunning;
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
  await syncWallpaperFolders();
  await renderWallpaper();
  const added = wallpapers.length - before;
  toast(added > 0 ? `Из папки добавлено видео: ${formatCount(added)}` : 'В папке не нашлось видео (mp4, m4v, mov, webm)');
  if (added > 0 && !wallpaperRunning) await activateWallpaper(wallpapers[before]);
});

$('wallpaper-folders').addEventListener('click', (event) => {
  const button = event.target.closest('.wall-chip__remove');
  if (button) removeWallpaperFolder(button.dataset.folder);
});

$('wallpaper-toggle').addEventListener('change', async () => {
  await toggleWallpaper();
  renderWallpaperState();
});

$('wallpaper-rescan').addEventListener('click', async () => {
  if (!requireApp()) return;
  if (wallpaperFolders.length === 0) {
    toast('Папок с видео пока нет');
    return;
  }
  const before = wallpapers.length;
  await syncWallpaperFolders();
  const added = wallpapers.length - before;
  toast(added > 0 ? `Найдено новых видео: ${formatCount(added)}` : 'Новых видео не нашлось');
  if (currentView === 'wallpaper') renderWallpaper();
});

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
  if (isBind(event, 'item-play') && !tile.classList.contains('is-missing')) {
    event.preventDefault();
    activateWallpaper(tile.dataset.path);
  } else if (isBind(event, 'item-remove')) {
    event.preventDefault();
    removeWallpaper(tile.dataset.path);
  }
});

let ui = { ...DEFAULT_UI };

let coverTint = null;
let currentCoverUrl = null;

let blurUrl = null;

function setBlurBackground(url) {
  const layers = document.querySelectorAll('#app-bg i');
  if (!url) {
    blurUrl = null;
    for (const layer of layers) layer.classList.remove('is-on');
    setTimeout(() => {
      for (const layer of layers) if (!layer.classList.contains('is-on')) layer.style.backgroundImage = '';
    }, 900);
    return;
  }
  if (url === blurUrl) return;
  blurUrl = url;
  const next = layers[0].classList.contains('is-on') ? layers[1] : layers[0];
  const previous = next === layers[0] ? layers[1] : layers[0];
  next.style.backgroundImage = `url("${url}")`;
  next.classList.add('is-on');
  previous.classList.remove('is-on');
  setTimeout(() => {
    if (!previous.classList.contains('is-on')) previous.style.backgroundImage = '';
  }, 900);
}

function applyTint() {
  if (!ui.adapt || !coverTint) return;
  applyColors(
    ui.adaptAccent ? coverTint.accent : accentValue(ui),
    ui.adaptBg ? coverTint.background : backgroundValue(ui),
  );
}

function dominantColor(url) {
  return new Promise((resolve) => {
    const image = new Image();
    image.onerror = () => resolve(null);
    image.onload = () => {
      try {
        const size = 32;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, size, size);
        const { data } = context.getImageData(0, 0, size, size);
        const buckets = new Map();
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          if (data[i + 3] < 128) continue;
          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const lightness = (max + min) / 510;
          if (lightness < 0.08 || lightness > 0.95) continue;
          const saturation = max === 0 ? 0 : (max - min) / max;
          const weight = 0.15 + saturation * saturation;
          const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
          const bucket = buckets.get(key) ?? { weight: 0, r: 0, g: 0, b: 0 };
          bucket.weight += weight;
          bucket.r += r * weight;
          bucket.g += g * weight;
          bucket.b += b * weight;
          buckets.set(key, bucket);
        }
        let best = null;
        for (const bucket of buckets.values()) {
          if (!best || bucket.weight > best.weight) best = bucket;
        }
        resolve(best ? [best.r / best.weight, best.g / best.weight, best.b / best.weight] : null);
      } catch {
        resolve(null);
      }
    };
    image.src = url;
  });
}

async function refreshTint() {
  if (!ui.adapt || !currentCoverUrl) {
    coverTint = null;
    applyUiStyles(ui);
    setBlurBackground(null);
    return;
  }
  const url = currentCoverUrl;
  setBlurBackground(ui.adaptBlur ? url : null);
  if (!ui.adaptAccent && !ui.adaptBg) {
    coverTint = null;
    applyUiStyles(ui);
    return;
  }
  const rgb = await dominantColor(url);
  if (url !== currentCoverUrl || !ui.adapt) return;
  coverTint = rgb ? tintFromColor(rgb) : null;
  applyUiStyles(ui);
  applyTint();
}

function setupTitlebar() {
  if (!isTauri) return;
  document.documentElement.dataset.chrome = 'custom';
  const win = getCurrentWindow();
  const shape = $('win-max-shape');
  const paint = async () => {
    const maximized = await win.isMaximized().catch(() => false);
    $('win-max').title = maximized ? 'Восстановить' : 'Развернуть';
    shape.setAttribute('x', maximized ? '3.5' : '2.5');
    shape.setAttribute('y', maximized ? '1.5' : '2.5');
    $('win-max').classList.toggle('is-maximized', maximized);
  };
  $('win-min').addEventListener('click', () => win.minimize());
  $('win-max').addEventListener('click', () => win.toggleMaximize());
  $('win-close').addEventListener('click', () => win.close());
  win.onResized(paint).catch(() => {});
  paint();
}

let miniShown = null;

function updateMini() {
  const mini = window.innerWidth < 660 || window.innerHeight < 420;
  document.documentElement.dataset.mini = mini ? 'on' : 'off';
  if (mini === miniShown) return;
  miniShown = mini;
  const footer = document.querySelector('.player');
  if (mini) footer.setAttribute('data-tauri-drag-region', '');
  else footer.removeAttribute('data-tauri-drag-region');
  if (isTauri) getCurrentWindow().setAlwaysOnTop(mini && Boolean(settings.get('miniPin'))).catch(() => {});
}

$('mini-pin').addEventListener('click', () => {
  const pinned = !settings.get('miniPin');
  settings.set('miniPin', pinned);
  $('mini-pin').setAttribute('aria-pressed', String(pinned));
  $('mini-pin').title = pinned ? 'Открепить' : 'Закрепить поверх окон';
  if (isTauri) getCurrentWindow().setAlwaysOnTop(pinned).catch(() => {});
});

window.addEventListener('resize', updateMini);

$('mini-expand').addEventListener('click', async () => {
  if (!isTauri) return;
  const { LogicalSize } = await import('@tauri-apps/api/dpi');
  const win = getCurrentWindow();
  if (await win.isMaximized()) await win.unmaximize();
  await win.setSize(new LogicalSize(1180, 760));
});

let zoomShown = null;
let zoomRun = 0;

async function animateZoom(target) {
  const run = ++zoomRun;
  const webview = getCurrentWebview();
  const from = zoomShown ?? target;
  if (zoomShown === null || !ui.anim || !ui.animZoom || Math.abs(target - from) < 0.001) {
    zoomShown = target;
    webview.setZoom(target).catch(() => {});
    return;
  }
  const started = performance.now();
  const duration = 280;
  while (run === zoomRun) {
    const t = Math.min(1, (performance.now() - started) / duration);
    zoomShown = from + (target - from) * (1 - (1 - t) ** 3);
    await webview.setZoom(zoomShown).catch(() => {});
    if (t >= 1) {
      zoomShown = target;
      break;
    }
  }
}

function applyUi() {
  applyUiStyles(ui);
  applyTint();
  if (isTauri && ui.zoom !== zoomShown) animateZoom(ui.zoom);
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
  for (const key of ANIM_KEYS) $(`ui-${key}`).checked = ui[key];
  const animOpen = Boolean(settings.get('animOpen'));
  $('anim-box').classList.toggle('is-open', animOpen);
  $('anim-toggle').setAttribute('aria-expanded', String(animOpen));
  $('anim-box').classList.toggle('is-off', !ui.anim);
  $('ui-glass').checked = ui.glass;
  $('ui-glass-row').hidden = !ui.glass;
  segmentGroup(
    $('ui-glass-style'),
    GLASS_STYLES.map((item) => ({ id: item.id, label: item.name })),
    ui.glassStyle,
    (glassStyle) => setUi({ glassStyle }),
  );
  $('voice-on').checked = Boolean(settings.get('voiceOn'));
  renderSidebarToggle();
  renderCalSettings();
  $('ui-adapt').checked = ui.adapt;
  $('ui-adapt-accent').checked = ui.adaptAccent;
  $('ui-adapt-bg').checked = ui.adaptBg;
  $('ui-adapt-blur').checked = ui.adaptBlur;
  const amount = $('ui-blur-amount');
  const brightness = $('ui-blur-opacity');
  amount.value = String(ui.blurAmount);
  brightness.value = String(Math.round(ui.blurOpacity * 100));
  paintRange(amount);
  paintRange(brightness);
  const open = Boolean(settings.get('adaptOpen'));
  $('adapt').classList.toggle('is-open', open);
  $('adapt-toggle').setAttribute('aria-expanded', String(open));
  $('adapt').classList.toggle('is-off', !ui.adapt);
  renderOnbAccent();
  $('setting-background').checked = Boolean(settings.get('background'));
}

const ANIM_KEYS = ['animViews', 'animBlur', 'animFold', 'animZoom', 'animHover', 'animColor'];
$('ui-anim').addEventListener('change', (event) => setUi({ anim: event.target.checked }));
for (const key of ANIM_KEYS) {
  $(`ui-${key}`).addEventListener('change', (event) => setUi({ [key]: event.target.checked }));
}
$('anim-toggle').addEventListener('click', () => {
  const open = !settings.get('animOpen');
  settings.set('animOpen', open);
  $('anim-box').classList.toggle('is-open', open);
  $('anim-toggle').setAttribute('aria-expanded', String(open));
});
$('ui-glass').addEventListener('change', (event) => setUi({ glass: event.target.checked }));

let layout = normalizeLayout(null);

function applyLayoutNow() {
  applyLayout(layout, {
    onRowHeight: (height) => {
      ROW_HEIGHT = height;
      trackList.setRowHeight(height);
    },
  });
}

function setLayout(patch) {
  layout = normalizeLayout({ ...layout, ...patch });
  settings.set('layout', layout);
  applyLayoutNow();
  renderLayoutControls();
}

function layoutSwitch(title, checked, onChange) {
  const row = el('label', 'switch-row');
  const text = el('span', 'switch-row__text');
  text.append(el('span', 'switch-row__title', title));
  const input = el('input', 'switch');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  row.append(text, input);
  return row;
}

function layoutChoice(title, key) {
  const row = el('div', 'opt-row');
  row.append(el('span', 'opt-row__title', title));
  const group = el('div', 'segmented');
  group.setAttribute('role', 'group');
  segmentGroup(
    group,
    CHOICES[key].map((item) => ({ id: item.id, label: item.label })),
    layout[key],
    (id) => setLayout({ [key]: id }),
  );
  row.append(group);
  return row;
}

function renderLayoutControls() {
  const list = $('layout-list');
  list.replaceChildren();
  const section = (title) => list.append(el('h3', 'sub-title', title));

  section('Расположение');
  list.append(layoutChoice('Боковая панель', 'side'), layoutChoice('Плеер', 'player'));

  section('Размеры');
  list.append(
    layoutChoice('Ширина боковой панели', 'sideWidth'),
    layoutChoice('Отступы', 'density'),
    layoutChoice('Строки треков', 'rows'),
    layoutChoice('Заголовки', 'titleSize'),
  );

  section('Разделы в боковой панели');
  layout.navOrder.forEach((id, index) => {
    const item = NAV_ITEMS.find((entry) => entry.id === id);
    const row = el('div', 'layout-nav');
    row.append(el('span', 'layout-nav__name', item.label));
    const tools = el('span', 'layout-nav__tools');
    for (const [delta, name, label] of [
      [-1, 'chevron', 'Выше'],
      [1, 'chevron', 'Ниже'],
    ]) {
      const button = el('button', 'icon-btn icon-btn--sm');
      button.type = 'button';
      button.title = label;
      button.setAttribute('aria-label', label);
      button.disabled = index + delta < 0 || index + delta >= layout.navOrder.length;
      const glyph = icon(name, 'icon--sm');
      if (delta < 0) glyph.style.transform = 'rotate(180deg)';
      button.append(glyph);
      button.addEventListener('click', () => {
        const next = [...layout.navOrder];
        [next[index], next[index + delta]] = [next[index + delta], next[index]];
        setLayout({ navOrder: next });
      });
      tools.append(button);
    }
    if (!item.locked) {
      const input = el('input', 'switch');
      input.type = 'checkbox';
      input.checked = !layout.navHidden.includes(id);
      input.setAttribute('aria-label', `Показывать: ${item.label}`);
      input.addEventListener('change', () => {
        const hidden = new Set(layout.navHidden);
        if (input.checked) hidden.delete(id);
        else hidden.add(id);
        setLayout({ navHidden: [...hidden] });
      });
      tools.append(input);
    }
    row.append(tools);
    list.append(row);
  });

  let group = null;
  for (const toggle of TOGGLES) {
    if (toggle.group !== group) {
      group = toggle.group;
      section(group);
    }
    list.append(layoutSwitch(toggle.label, layout[toggle.key], (value) => setLayout({ [toggle.key]: value })));
  }
}

$('layout-reset').addEventListener('click', () => {
  layout = normalizeLayout(null);
  settings.set('layout', layout);
  applyLayoutNow();
  renderLayoutControls();
  toast('Интерфейс вернулся к стандартному');
});

function saveBinds() {
  settings.set('binds', bindOverrides);
  renderBinds();
}

function renderBinds() {
  const list = $('binds-list');
  $('binds-on').checked = settings.get('bindsOn') !== false;
  list.classList.toggle('is-off', settings.get('bindsOn') === false);
  list.replaceChildren();
  let group = null;
  for (const action of BIND_ACTIONS) {
    if (action.group !== group) {
      group = action.group;
      list.append(el('h3', 'sub-title', group));
    }
    const combo = bindOf(action.id, bindOverrides);
    const row = el('div', 'bind-row');
    const chip = el('button', 'bind-chip', formatCombo(combo));
    chip.type = 'button';
    chip.classList.toggle('is-empty', !combo);
    chip.title = 'Нажмите, потом сочетание клавиш';
    chip.addEventListener('click', () => captureBind(action.id, chip));
    const keys = el('span', 'bind-row__keys');
    keys.append(chip);
    if (combo) {
      const clear = el('button', 'icon-btn icon-btn--sm');
      clear.type = 'button';
      clear.title = 'Убрать бинд';
      clear.setAttribute('aria-label', 'Убрать бинд');
      clear.append(icon('close', 'icon--sm'));
      clear.addEventListener('click', () => {
        bindOverrides = { ...bindOverrides, [action.id]: '' };
        saveBinds();
      });
      keys.append(clear);
    }
    if (action.id in bindOverrides) {
      const reset = el('button', 'icon-btn icon-btn--sm');
      reset.type = 'button';
      reset.title = 'Вернуть по умолчанию';
      reset.setAttribute('aria-label', 'Вернуть по умолчанию');
      reset.append(icon('refresh', 'icon--sm'));
      reset.addEventListener('click', () => {
        const next = { ...bindOverrides };
        delete next[action.id];
        bindOverrides = next;
        saveBinds();
      });
      keys.append(reset);
    }
    row.append(el('span', 'bind-row__name', action.label), keys);
    list.append(row);
  }
}

function captureBind(id, chip) {
  chip.textContent = 'Нажмите сочетание…';
  chip.classList.add('is-capturing');
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    document.removeEventListener('keydown', onKey, true);
    chip.removeEventListener('blur', finish);
    renderBinds();
  };
  const onKey = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      finish();
      return;
    }
    const combo = comboFromEvent(event);
    if (!combo) return;
    const clash = findConflict(id, combo, bindOverrides);
    if (clash) {
      toast(`Это сочетание уже занято: ${clash.label}`, { type: 'error' });
      return;
    }
    const base = BIND_ACTIONS.find((action) => action.id === id).combo;
    const next = { ...bindOverrides };
    if (combo === base) delete next[id];
    else next[id] = combo;
    bindOverrides = next;
    settings.set('binds', bindOverrides);
    finish();
  };
  document.addEventListener('keydown', onKey, true);
  chip.addEventListener('blur', finish);
}

$('binds-on').addEventListener('change', (event) => {
  settings.set('bindsOn', event.target.checked);
  renderBinds();
});

$('binds-reset').addEventListener('click', () => {
  bindOverrides = {};
  saveBinds();
  toast('Бинды вернулись к стандартным');
});

$('voice-on').addEventListener('change', (event) => {
  settings.set('voiceOn', event.target.checked);
  setVoiceEnabled(event.target.checked);
});

function renderSidebarToggle() {
  const label = ui.compact ? 'Развернуть панель' : 'Свернуть панель';
  $('sidebar-toggle').title = label;
  $('sidebar-toggle').setAttribute('aria-label', label);
  for (const item of document.querySelectorAll('.nav-item')) {
    item.title = ui.compact ? item.querySelector('span')?.textContent ?? '' : '';
  }
}

$('sidebar-toggle').addEventListener('click', () => {
  const sidebar = document.querySelector('.sidebar');
  if (ui.anim && ui.animBlur) {
    sidebar.classList.remove('is-morphing');
    void sidebar.offsetWidth;
    sidebar.classList.add('is-morphing');
    setTimeout(() => sidebar.classList.remove('is-morphing'), 460);
  }
  setUi({ compact: !ui.compact });
});
$('ui-adapt').addEventListener('change', (event) => {
  setUi({ adapt: event.target.checked });
  refreshTint();
});
for (const [id, key] of [
  ['ui-adapt-accent', 'adaptAccent'],
  ['ui-adapt-bg', 'adaptBg'],
  ['ui-adapt-blur', 'adaptBlur'],
]) {
  $(id).addEventListener('change', (event) => {
    setUi({ [key]: event.target.checked });
    refreshTint();
  });
}
$('ui-blur-amount').addEventListener('input', (event) => {
  paintRange(event.target);
  setUi({ blurAmount: Number(event.target.value) }, { rerender: false });
});
$('ui-blur-opacity').addEventListener('input', (event) => {
  paintRange(event.target);
  setUi({ blurOpacity: Number(event.target.value) / 100 }, { rerender: false });
});
$('adapt-toggle').addEventListener('click', () => {
  const open = !settings.get('adaptOpen');
  settings.set('adaptOpen', open);
  $('adapt').classList.toggle('is-open', open);
  $('adapt-toggle').setAttribute('aria-expanded', String(open));
});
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

const settingsCards = [];

function setupSettingsFold() {
  const opened = new Set(Array.isArray(settings.get('settingsOpen')) ? settings.get('settingsOpen') : []);
  for (const card of document.querySelectorAll('#settings-scroll > .card')) {
    const title = card.querySelector('h2')?.textContent.trim() ?? '';
    const body = el('div', 'card__body');
    const inner = el('div', 'card__inner');
    while (card.firstChild) inner.append(card.firstChild);
    body.append(inner);
    const fold = el('button', 'card__fold');
    fold.type = 'button';
    fold.append(icon('chevron', 'icon--sm'), el('span', 'card__fold-title', title));
    card.classList.add('card--fold');
    card.append(fold, body);
    const item = { card, title, fold, open: opened.has(title) };
    const paint = () => {
      const show = item.open;
      card.classList.toggle('is-open', show);
      fold.setAttribute('aria-expanded', String(show));
    };
    item.paint = paint;
    fold.addEventListener('click', () => {
      item.open = !item.open;
      settings.set('settingsOpen', settingsCards.filter((entry) => entry.open).map((entry) => entry.title));
      paint();
    });
    settingsCards.push(item);
    paint();
  }
}

const onbSteps = [
  { title: 'Добро пожаловать', render: renderOnbIntro },
  { title: 'Из чего состоит', render: renderOnbHow },
  { title: 'Нагрузка', render: renderOnbUsage },
  { title: 'Настройка', render: renderOnbSetup },
];
let onbIndex = 0;

function onbTile(name, text, index) {
  const tile = el('div', 'onb-tile');
  tile.style.setProperty('--i', String(index));
  tile.append(icon(name, 'icon--lg'), el('span', 'onb-tile__text', text));
  return tile;
}

function renderOnbIntro(body) {
  const grid = el('div', 'onb-tiles');
  const tiles = [
    ['note', 'Музыка из ваших папок'],
    ['film', 'Живые обои на рабочий стол'],
    ['play', 'Полноэкранный плеер'],
    ['edit', 'Цвета под обложку'],
    ['volume', 'Калибровка звука'],
    ['queue', 'Системный плеер и трей'],
  ];
  tiles.forEach(([name, text], index) => grid.append(onbTile(name, text, index)));
  body.append(el('p', 'onb__lead', 'Лёгкий плеер и живые обои. Без интернета и аккаунтов.'), grid);
}

function buildUsagePanel(focusCore = false) {
  const items = [
    { key: 'total', name: 'Всё приложение' },
    { key: 'app', name: 'Ядро' },
    { key: 'web', name: 'Интерфейс' },
  ];
  const root = el('div', focusCore ? 'usage usage--focus' : 'usage');
  const cards = {};
  for (const item of items) {
    const card = el('div', 'ucard');
    if (focusCore && item.key === 'app') card.classList.add('ucard--core');
    const memory = el('span', 'ucard__mem', '-');
    const cpu = el('span', 'ucard__cpu', '-');
    const bar = el('span', 'ucard__bar');
    const fill = el('i');
    bar.append(fill);
    card.append(el('span', 'ucard__name', item.name), memory, cpu, bar);
    cards[item.key] = { card, memory, cpu, fill, mb: 0 };
    root.append(card);
  }
  const again = el('button', 'btn ucard__again', 'Обновить');
  again.type = 'button';
  root.append(again);

  const countTo = (cell, target) => {
    const start = cell.mb;
    cell.mb = target;
    const began = performance.now();
    const duration = document.documentElement.dataset.anim === 'off' ? 0 : 650;
    const tick = (now) => {
      const k = duration === 0 ? 1 : Math.min(1, (now - began) / duration);
      const eased = 1 - Math.pow(1 - k, 3);
      cell.memory.textContent = `${Math.round(start + (target - start) * eased)} МБ`;
      if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  let run = 0;
  let measuredAt = 0;
  const measure = async () => {
    const current = ++run;
    root.classList.add('is-measuring');
    again.disabled = true;
    try {
      const usage = await invoke('resource_usage');
      if (current !== run) return;
      const total = Math.max(usage.totalMb, 1);
      const data = {
        total: { mb: usage.totalMb, cpu: usage.cpuTotalPercent, share: 1 },
        app: { mb: usage.appMb, cpu: usage.appCpuPercent, share: usage.appMb / total },
        web: { mb: usage.webviewMb, cpu: usage.webviewCpuPercent, share: usage.webviewMb / total },
      };
      for (const key of Object.keys(data)) {
        const cell = cards[key];
        countTo(cell, data[key].mb);
        cell.cpu.textContent = `${data[key].cpu.toFixed(1)}% процессора`;
        cell.fill.style.width = `${Math.max(2, Math.round(data[key].share * 100))}%`;
      }
      measuredAt = performance.now();
    } catch {
      if (current !== run) return;
      for (const cell of Object.values(cards)) {
        cell.memory.textContent = '-';
        cell.cpu.textContent = '-';
        cell.fill.style.width = '0%';
      }
    } finally {
      if (current === run) {
        root.classList.remove('is-measuring');
        again.disabled = false;
      }
    }
  };
  again.addEventListener('click', measure);
  return { root, measure, cancel: () => (run += 1), age: () => (measuredAt === 0 ? Infinity : performance.now() - measuredAt) };
}

let onbUsage = null;

function renderOnbHow(body) {
  const part = (name, title, text) => {
    const box = el('div', 'how__box');
    box.append(icon(name, 'icon--lg'), el('span', 'how__title', title), el('span', 'how__text', text));
    return box;
  };
  const diagram = el('div', 'how');
  diagram.append(
    part('settings', 'Ядро', 'Rust: файлы, звук, трей'),
    part('play', 'Окно', 'WebView2: интерфейс'),
    part('film', 'Обои', 'Отдельное окно с видео'),
  );
  body.append(
    el('p', 'onb__lead', 'Спрячете окно в трей: интерфейс выгрузится, а музыка и обои продолжат играть.'),
    diagram,
  );
}

function renderOnbUsage(body) {
  onbUsage = buildUsagePanel(true);
  body.append(onbUsage.root);
  onbUsage.measure();
}

function onbSwitch(title, checked, onChange) {
  const label = el('label', 'switch-row');
  const text = el('span', 'switch-row__text');
  text.append(el('span', 'switch-row__title', title));
  const input = el('input', 'switch');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  label.append(text, input);
  return label;
}

function renderOnbSetup(body) {
  const note = () => (library.size > 0 ? `В библиотеке: ${formatCount(library.size)} ${tracksWord(library.size)}` : '');

  const folder = el('div', 'opt-row');
  const folderButton = el('button', 'btn btn--accent', 'Добавить папку');
  folderButton.type = 'button';
  const count = el('span', 'view-meta', note());
  folderButton.addEventListener('click', async () => {
    await addFolders();
    count.textContent = note();
  });
  const folderTools = el('span', 'onb__inline');
  folderTools.append(count, folderButton);
  folder.append(el('span', 'opt-row__title', 'Музыка'), folderTools);

  const wallpaper = el('div', 'opt-row');
  const wallpaperButton = el('button', 'btn', 'Выбрать видео');
  wallpaperButton.type = 'button';
  wallpaperButton.addEventListener('click', () => {
    closeOnboarding();
    showView('wallpaper');
  });
  wallpaper.append(el('span', 'opt-row__title', 'Обои'), wallpaperButton);

  const sound = el('div', 'opt-row');
  const soundButton = el('button', 'btn', 'Пройти калибровку');
  soundButton.type = 'button';
  soundButton.addEventListener('click', () => {
    closeOnboarding();
    openCalibration();
  });
  sound.append(el('span', 'opt-row__title', 'Звук'), soundButton);

  const accent = el('div', 'opt-row');
  const swatches = el('div', 'swatches');
  swatches.id = 'onb-accent';
  accent.append(el('span', 'opt-row__title', 'Цвет акцента'), swatches);

  body.append(
    folder,
    wallpaper,
    sound,
    accent,
    onbSwitch('Подстройка под обложку', ui.adapt, (adapt) => {
      setUi({ adapt });
      refreshTint();
    }),
    onbSwitch('Анимации', ui.anim, (anim) => setUi({ anim })),
    onbSwitch('Работать в фоне', Boolean(settings.get('background')), (enabled) => {
      settings.set('background', enabled);
      applyBackgroundMode(enabled);
    }),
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
    body: 'Удалятся библиотека, плейлисты, список обоев и все настройки. Видеообои выключатся. Файлы на диске останутся. Вернуть назад нельзя.',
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
  closeCalibration();
  setBlurBackground(null);
  closeNowPlaying();
  player.setUiVisible?.(false);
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
  player.setUiVisible?.(true);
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
  const query = $('playlist-search').value.trim().toLowerCase();
  let shown = 0;
  nodes.forEach((item, index) => {
    const match = !query || playlists.list[index].name.toLowerCase().includes(query);
    item.hidden = !match;
    if (match) shown += 1;
  });
  $('playlist-nav').replaceChildren(...nodes);
  $('playlist-nav-empty').hidden = nodes.length > 0;
  $('playlist-search-box').hidden = nodes.length === 0;
  $('playlist-nav-none').hidden = nodes.length === 0 || shown > 0;
}

$('playlist-search').addEventListener('input', () => renderPlaylistNav());
$('playlist-search').addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && $('playlist-search').value) {
    event.preventDefault();
    $('playlist-search').value = '';
    renderPlaylistNav();
  }
});

let sidebarWheelAt = 0;
document.querySelector('.sidebar').addEventListener(
  'wheel',
  (event) => {
    if (event.ctrlKey) return;
    event.preventDefault();
    const now = performance.now();
    if (now - sidebarWheelAt < 320 || Math.abs(event.deltaY) < 4) return;
    sidebarWheelAt = now;
    const items = [
      ...[...document.querySelectorAll('.nav-item:not([hidden])')].sort((a, b) => Number(a.style.order) - Number(b.style.order)),
      ...(layout.playlists ? document.querySelectorAll('.playlist-nav li:not([hidden]) .playlist-link') : []),
    ];
    const at = items.findIndex((item) => item.classList.contains('is-active'));
    const target = items[Math.min(items.length - 1, Math.max(0, at + (event.deltaY > 0 ? 1 : -1)))];
    if (target && target !== items[at]) {
      target.click();
      target.scrollIntoView({ block: 'nearest' });
    }
  },
  { passive: false },
);

$('playlist-nav').addEventListener('click', (event) => {
  const button = event.target.closest('.playlist-link');
  if (button) openPlaylist(button.dataset.id);
});

$('playlist-new').addEventListener('click', () => createPlaylistDialog());

function openPlaylist(id) {
  if (!playlists.get(id)) return;
  const again = currentView === 'playlist' && currentPlaylistId !== id;
  const from = playlists.list.findIndex((item) => item.id === currentPlaylistId);
  const to = playlists.list.findIndex((item) => item.id === id);
  currentPlaylistId = id;
  showView('playlist', again ? { again: true, dir: to >= from ? 'up' : 'down' } : {});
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

  if (isBind(event, 'move-up') || isBind(event, 'move-down')) {
    event.preventDefault();
    const target = index + (isBind(event, 'move-up') ? -1 : 1);
    if (!playlists.move(playlist.id, index, target)) return;
    savePlaylists();
    renderPlaylist();
    playlistList.children[target]?.focus();
  } else if (isBind(event, 'item-remove')) {
    event.preventDefault();
    removeFromPlaylist(index);
    (playlistList.children[index] ?? playlistList.lastElementChild)?.focus();
  } else if (isBind(event, 'item-play')) {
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

let pendingSwap = null;

function showView(name, { again = false, dir = null } = {}) {
  pendingSwap?.();
  const current = [...document.querySelectorAll('.view')].find((view) => !view.hidden);
  const animate = Boolean(current) && (current.id !== `view-${name}` || again) && ui.anim && ui.animViews && !uiSuspended;
  if (dir) document.documentElement.dataset.dir = dir;
  else if (current) {
    const order = ['library', 'queue', 'wallpaper', 'settings', 'playlist'];
    const from = order.indexOf(current.id.replace('view-', ''));
    document.documentElement.dataset.dir = order.indexOf(name) >= from ? 'up' : 'down';
  }
  currentView = name;
  for (const button of document.querySelectorAll('.nav-item')) {
    const active = button.dataset.view === name;
    button.classList.toggle('is-active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  closeMenu();

  const apply = () => {
    pendingSwap = null;
    if (currentView !== name) return;
    for (const view of document.querySelectorAll('.view')) {
      view.classList.remove('is-leaving');
      view.hidden = view.id !== `view-${name}`;
    }
    renderPlaylistNav();
    if (name === 'library') trackList.refresh();
    if (name === 'queue') renderQueue();
    if (name === 'settings') renderSettings();
    if (name === 'wallpaper') renderWallpaper();
    else unloadWallpaperTiles();
    if (name === 'playlist') renderPlaylist();
  };

  if (!animate) {
    apply();
    return;
  }
  current.classList.add('is-leaving');
  const timer = setTimeout(apply, 150);
  pendingSwap = () => {
    clearTimeout(timer);
    apply();
  };
}

for (const button of document.querySelectorAll('.nav-item')) {
  button.addEventListener('click', () => showView(button.dataset.view));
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

player.addEventListener('nativeerror', (event) => {
  const { track, path, message } = event.detail;
  const title = track ? track.title : path.split(/[\\/]/).pop();
  toast(`«${title}»: ${message}`, {
    type: 'error',
    action: { label: 'Убрать из библиотеки', onClick: () => removeTracks([path]) },
  });
});

player.addEventListener('errorstop', () => {
  toast('Остановился: несколько треков подряд не открылись. Проверьте, на месте ли папки с музыкой', {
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
  if (np.open) {
    if (isBind(event, 'np-close')) closeNowPlaying();
    else if (isBind(event, 'np-next')) playNext();
    else if (isBind(event, 'np-prev')) playPrev();
    else if (isBind(event, 'play-pause') && event.target.tagName !== 'BUTTON') {
      event.preventDefault();
      togglePlay();
    }
    return;
  }
  if (event.key === 'Escape') {
    if (!dom.menu.hidden) closeMenu();
    else if (!dom.modal.hidden) closeModal();
    else if (document.activeElement === dom.search && dom.search.value) clearSearch();
    return;
  }
  if (!dom.modal.hidden) return;

  if (isBind(event, 'search')) {
    event.preventDefault();
    showView('library');
    const focusSearch = () => {
      dom.search.focus();
      dom.search.select();
    };
    if (dom.search.offsetParent) focusSearch();
    else setTimeout(focusSearch, 190);
    return;
  }

  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input[type="text"]')) return;

  if (isBind(event, 'play-pause') && !target?.closest('button, input, .menu')) {
    event.preventDefault();
    togglePlay();
  } else if (isBind(event, 'next')) {
    event.preventDefault();
    playNext();
  } else if (isBind(event, 'prev')) {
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

  setVoiceEnabled(Boolean(settings.get('voiceOn')));
  setupTitlebar();
  $('mini-pin').setAttribute('aria-pressed', String(Boolean(settings.get('miniPin'))));
  updateMini();
  bindOverrides = normalizeBinds(settings.get('binds'));
  renderBinds();
  layout = normalizeLayout(settings.get('layout'));
  applyLayoutNow();
  renderLayoutControls();
  ui = normalizeUi(settings.get('ui'));
  if (!settings.get('designV2')) {
    ui = normalizeUi({ ...ui, accent: 'ios', radius: 'round' });
    settings.set('ui', ui);
    settings.set('designV2', true);
  }
  applyUi();
  setupSettingsFold();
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
          `Не нашлось папок: ${missingFolders.length}. Их треки не играют, пока папки не вернутся. Подробнее в настройках`,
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

  if (player.init) await player.init();
  const engineBusy = Boolean(player.current);
  if (!engineBusy) {
    player.volume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 0.8;
    player.repeat = REPEAT_TITLES[savedRepeat] ? savedRepeat : 'off';
    player.setMuted(savedMuted);
    player.setShuffle(savedShuffle);
    player.setQueue(savedQueue);
  }
  lastQueueSaved = player.queue.join('\n');
  applyEqFromSettings();

  renderLibrary();
  renderNowPlaying();
  renderPlayState();
  renderModes();
  renderVolume();
  renderTime();
  renderQueue();

  const lastPath = settings.get('lastPath');
  if (!engineBusy && typeof lastPath === 'string' && library.has(lastPath)) {
    const position = Number(settings.get('lastPosition')) || 0;
    player.restore(library.visiblePaths(), lastPath, position);
    const index = library.view.findIndex((track) => track.path === lastPath);
    if (index >= 0) trackList.scrollToIndex(index, { center: true });
  }

  if (!settings.get('onboarded') && library.size === 0 && folders.length === 0 && files.length === 0) {
    openOnboarding();
  }

  if (isTauri) {
    await listen('scan-progress', (event) => onScanProgress(event.payload));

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

const np = { open: false, items: new Map(), seeking: false };
const NP_GEOMETRY = {
  0: { scale: 1, shift: 0, alpha: 1 },
  1: { scale: 0.62, shift: 322, alpha: 0.78 },
  2: { scale: 0.44, shift: 452, alpha: 0.46 },
  3: { scale: 0.32, shift: 548, alpha: 0.2 },
};

async function coverFor(path) {
  if (coverCache.has(path)) return coverCache.get(path);
  let url = null;
  if (isTauri) {
    try {
      url = await invoke('get_cover', { path });
    } catch {
      url = null;
    }
  }
  coverCache.set(path, url);
  if (coverCache.size > COVER_CACHE_LIMIT) coverCache.delete(coverCache.keys().next().value);
  return url;
}

function npEntries() {
  const entries = [];
  const before = player.previous(3).reverse();
  before.forEach((track, index) => entries.push({ track, offset: index - before.length }));
  if (player.current) entries.push({ track: player.current, offset: 0 });
  const queued = player.queue.map((path) => library.get(path)).filter(Boolean);
  [...queued, ...player.upcoming(6)].slice(0, 3).forEach((track, index) => entries.push({ track, offset: index + 1 }));
  return entries;
}

function npCreateItem(track) {
  const item = el('div', 'np__item');
  item.dataset.path = track.path;
  const cover = el('div', 'np__cover');
  const image = document.createElement('img');
  image.alt = '';
  image.hidden = true;
  cover.append(image, icon('note', 'np__placeholder'));
  const label = el('div', 'np__label');
  label.append(el('span', 'np__title', track.title), el('span', 'np__artist', track.artist || UNKNOWN_ARTIST));
  item.append(cover, label);
  item.addEventListener('click', () => npPick(item.dataset.path));
  coverFor(track.path).then((url) => {
    if (!url || !item.isConnected) return;
    image.src = url;
    image.hidden = false;
    cover.querySelector('.np__placeholder').hidden = true;
    if (item.classList.contains('is-center')) npBackground(url);
  });
  return item;
}

function npBackground(url) {
  $('np-bg').style.backgroundImage = url ? `url("${url}")` : '';
}

function npPick(path) {
  if (player.current && player.current.path === path) {
    togglePlay();
    return;
  }
  const queueIndex = player.queue.indexOf(path);
  if (queueIndex >= 0) player.playFromQueue(queueIndex);
  else player.jumpTo(path);
}

function renderNpStage() {
  if (!np.open) return;
  const stage = $('np-stage');
  const fit = Math.min(1, window.innerWidth / 1180, (stage.clientHeight || 600) / 560);
  const seen = new Set();

  for (const { track, offset } of npEntries()) {
    if (seen.has(track.path)) continue;
    seen.add(track.path);
    let item = np.items.get(track.path);
    if (!item) {
      item = npCreateItem(track);
      np.items.set(track.path, item);
      stage.append(item);
    }
    const geometry = NP_GEOMETRY[Math.abs(offset)];
    const size = Math.round(380 * fit * geometry.scale);
    const shift = Math.sign(offset) * geometry.shift * fit;
    item.classList.remove('is-leaving');
    item.classList.toggle('is-center', offset === 0);
    item.classList.toggle('is-far', Math.abs(offset) >= 2);
    item.style.width = `${size}px`;
    item.style.top = `${Math.round(stage.clientHeight / 2 - size / 2 - 40 * fit)}px`;
    item.style.transform = `translateX(calc(-50% + ${Math.round(shift)}px))`;
    item.style.opacity = String(geometry.alpha);
    item.style.zIndex = String(10 - Math.abs(offset));
    item.dataset.offset = String(offset);
    if (offset === 0) {
      const cached = coverCache.get(track.path);
      if (cached) npBackground(cached);
    }
  }

  for (const [path, item] of np.items) {
    if (seen.has(path)) continue;
    np.items.delete(path);
    item.classList.add('is-leaving');
    item.style.opacity = '0';
    setTimeout(() => item.remove(), 450);
  }
  if (!player.current) npBackground(null);
}

function renderNpPlay() {
  if (!np.open) return;
  const playing = player.playing;
  $('np-play-icon').firstElementChild.setAttribute('href', playing ? '#i-pause' : '#i-play');
  $('np-play').title = playing ? 'Пауза' : 'Воспроизвести';
}

function renderNpTime() {
  if (!np.open || np.seeking) return;
  const duration = player.duration;
  const time = player.current ? player.currentTime : 0;
  const seek = $('np-seek');
  seek.value = duration > 0 ? String(Math.round((time / duration) * 1000)) : '0';
  seek.disabled = !player.current || duration <= 0;
  paintRange(seek);
  $('np-time-current').textContent = formatDuration(time);
  $('np-time-total').textContent = formatDuration(duration);
}

function openNowPlaying() {
  if (!player.current || np.open) return;
  np.open = true;
  $('np').hidden = false;
  renderNpStage();
  renderNpPlay();
  renderNpTime();
  $('np-play').focus();
}

function closeNowPlaying() {
  if (!np.open) return;
  np.open = false;
  $('np').hidden = true;
  for (const item of np.items.values()) item.remove();
  np.items.clear();
  npBackground(null);
}

player.addEventListener('trackchange', () => {
  if (!np.open) return;
  if (!player.current) closeNowPlaying();
  else renderNpStage();
  renderNpTime();
});
player.addEventListener('queuechange', renderNpStage);
player.addEventListener('state', renderNpPlay);
player.addEventListener('time', renderNpTime);
window.addEventListener('resize', renderNpStage);

$('np-close').addEventListener('click', closeNowPlaying);
$('np-prev').addEventListener('click', playPrev);
$('np-next').addEventListener('click', playNext);
$('np-play').addEventListener('click', togglePlay);
$('np-seek').addEventListener('input', (event) => {
  np.seeking = true;
  paintRange(event.target);
  const duration = player.duration;
  $('np-time-current').textContent = formatDuration((Number(event.target.value) / 1000) * duration);
});
$('np-seek').addEventListener('change', (event) => {
  np.seeking = false;
  player.seek((Number(event.target.value) / 1000) * player.duration);
});
$('np-stage').addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    if (Math.abs(event.deltaY) < 8) return;
    if (event.deltaY > 0) playNext();
    else playPrev();
  },
  { passive: false },
);

const CAL_BANDS = [125, 250, 500, 1000, 2000, 4000, 8000];
const CAL_REF = 3;
const cal = { open: false, step: 0, levels: [], slider: 400 };

function calGains(levels) {
  const decibels = levels.map((level) => -60 + 60 * level);
  return decibels.map((value) => Math.max(-9, Math.min(9, Math.round((value - decibels[CAL_REF]) * 6) / 10)));
}

function calSend(type, data = {}) {
  if (player.send) player.send(type, data);
}

function formatGain(value) {
  const text = Math.abs(value).toFixed(1).replace('.', ',');
  if (value > 0) return `+${text} дБ`;
  if (value < 0) return `-${text} дБ`;
  return '0 дБ';
}

function applyEqFromSettings() {
  const gains = settings.get('eqGains');
  calSend('setEq', { gains: Array.isArray(gains) ? gains : [], enabled: Boolean(settings.get('eqOn')) });
}

function renderCalSettings() {
  const gains = settings.get('eqGains');
  const ready = Array.isArray(gains) && gains.length === CAL_BANDS.length;
  $('cal-on').checked = ready && Boolean(settings.get('eqOn'));
  $('cal-on').disabled = !ready;
  $('cal-reset').disabled = !ready;
  $('cal-start').textContent = ready ? 'Пройти тест заново' : 'Пройти тест';
}

function renderCal() {
  const last = CAL_BANDS.length;
  const done = cal.step >= last;
  $('cal-dots').replaceChildren(
    ...Array.from({ length: last + 1 }, (_, index) => el('i', index === cal.step ? 'is-active' : '')),
  );
  $('cal-title').textContent = done ? 'Результат' : 'Калибровка звука';
  const body = $('cal-body');
  body.replaceChildren();

  if (!done) {
    const freq = el('div', 'cal__freq', `${CAL_BANDS[cal.step]} Гц`);
    const slider = el('input', 'range cal__slider');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '1000';
    slider.step = '1';
    slider.value = String(cal.slider);
    slider.setAttribute('aria-label', 'Громкость тона');
    paintRange(slider);
    slider.addEventListener('input', () => {
      cal.slider = Number(slider.value);
      paintRange(slider);
      calSend('toneLevel', { level: cal.slider / 1000 });
    });
    body.append(
      el('p', 'onb__lead', `Шаг ${cal.step + 1} из ${last}. Опускайте ползунок, пока звук не исчезнет.`),
      freq,
      slider,
    );
    calSend('toneStart', { frequency: CAL_BANDS[cal.step], level: cal.slider / 1000 });
  } else {
    calSend('toneStop');
    const gains = calGains(cal.levels);
    const chart = el('div', 'cal__chart');
    gains.forEach((gain, index) => {
      const row = el('div', 'cal__row');
      const track = el('span', 'cal__track');
      const fill = el('i', gain >= 0 ? 'is-up' : 'is-down');
      fill.style.width = `${(Math.abs(gain) / 9) * 50}%`;
      track.append(fill);
      row.append(el('span', 'cal__band', `${CAL_BANDS[index]} Гц`), track, el('span', 'cal__gain', formatGain(gain)));
      chart.append(row);
    });
    body.append(el('p', 'onb__lead', 'Так звук будет подправлен под ваши наушники и слух.'), chart);
  }

  $('cal-back').hidden = cal.step === 0;
  $('cal-next').textContent = done ? 'Применить' : cal.step === last - 1 ? 'Показать результат' : 'Звук пропал';
}

function openCalibration() {
  if (!isTauri) {
    toast('Калибровка работает только в самом приложении', { type: 'error' });
    return;
  }
  player.pause();
  cal.open = true;
  cal.step = 0;
  cal.levels = [];
  cal.slider = 400;
  $('cal').hidden = false;
  renderCal();
  $('cal-next').focus();
}

function closeCalibration() {
  if (!cal.open) return;
  cal.open = false;
  calSend('toneStop');
  $('cal').hidden = true;
}

$('cal-start').addEventListener('click', openCalibration);
$('cal-cancel').addEventListener('click', closeCalibration);
$('cal-back').addEventListener('click', () => {
  if (cal.step === 0) return;
  cal.step -= 1;
  cal.slider = Math.round((cal.levels[cal.step] ?? 0.4) * 1000);
  renderCal();
});
$('cal-next').addEventListener('click', () => {
  if (cal.step < CAL_BANDS.length) {
    cal.levels[cal.step] = cal.slider / 1000;
    cal.step += 1;
    cal.slider = 400;
    renderCal();
    return;
  }
  settings.set('eqGains', calGains(cal.levels));
  settings.set('eqOn', true);
  applyEqFromSettings();
  closeCalibration();
  renderCalSettings();
  toast('Калибровка применена');
});
$('cal-on').addEventListener('change', (event) => {
  settings.set('eqOn', event.target.checked);
  applyEqFromSettings();
});
$('cal-reset').addEventListener('click', () => {
  settings.set('eqGains', []);
  settings.set('eqOn', false);
  applyEqFromSettings();
  renderCalSettings();
});

document.querySelector('.player__track').addEventListener('click', openNowPlaying);

boot().catch((err) => {
  console.error(err);
  toast(`Ошибка запуска: ${errorText(err)}`, { type: 'error' });
});
