export const BIND_ACTIONS = [
  { id: 'play-pause', group: 'Воспроизведение', label: 'Пауза и воспроизведение', scope: 'global', combo: 'Space' },
  { id: 'next', group: 'Воспроизведение', label: 'Следующий трек', scope: 'global', combo: 'Ctrl+ArrowRight' },
  { id: 'prev', group: 'Воспроизведение', label: 'Предыдущий трек', scope: 'global', combo: 'Ctrl+ArrowLeft' },
  { id: 'search', group: 'Воспроизведение', label: 'Поиск по библиотеке', scope: 'global', combo: 'Ctrl+KeyF' },
  { id: 'np-next', group: 'Полноэкранный плеер', label: 'Следующий трек', scope: 'np', combo: 'ArrowRight' },
  { id: 'np-prev', group: 'Полноэкранный плеер', label: 'Предыдущий трек', scope: 'np', combo: 'ArrowLeft' },
  { id: 'np-close', group: 'Полноэкранный плеер', label: 'Закрыть плеер', scope: 'np', combo: 'Escape' },
  { id: 'list-down', group: 'Список треков', label: 'Вниз', scope: 'list', combo: 'ArrowDown' },
  { id: 'list-up', group: 'Список треков', label: 'Вверх', scope: 'list', combo: 'ArrowUp' },
  { id: 'list-pagedown', group: 'Список треков', label: 'Страница вниз', scope: 'list', combo: 'PageDown' },
  { id: 'list-pageup', group: 'Список треков', label: 'Страница вверх', scope: 'list', combo: 'PageUp' },
  { id: 'list-home', group: 'Список треков', label: 'В начало', scope: 'list', combo: 'Home' },
  { id: 'list-end', group: 'Список треков', label: 'В конец', scope: 'list', combo: 'End' },
  { id: 'list-play', group: 'Список треков', label: 'Включить трек', scope: 'list', combo: 'Enter' },
  { id: 'list-all', group: 'Список треков', label: 'Выделить все', scope: 'list', combo: 'Ctrl+KeyA' },
  { id: 'list-clear', group: 'Список треков', label: 'Снять выделение', scope: 'list', combo: 'Escape' },
  { id: 'item-play', group: 'Очередь, плейлисты и обои', label: 'Включить', scope: 'items', combo: 'Enter' },
  { id: 'item-remove', group: 'Очередь, плейлисты и обои', label: 'Убрать', scope: 'items', combo: 'Delete' },
  { id: 'move-up', group: 'Очередь, плейлисты и обои', label: 'Сдвинуть выше', scope: 'items', combo: 'Alt+ArrowUp' },
  { id: 'move-down', group: 'Очередь, плейлисты и обои', label: 'Сдвинуть ниже', scope: 'items', combo: 'Alt+ArrowDown' },
];

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

const NAMES = {
  Space: 'Пробел',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Escape: 'Esc',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
};

export function normalizeBinds(raw) {
  const result = {};
  if (!raw || typeof raw !== 'object') return result;
  for (const action of BIND_ACTIONS) {
    if (typeof raw[action.id] === 'string' && raw[action.id] !== action.combo) result[action.id] = raw[action.id];
  }
  return result;
}

export function bindOf(id, overrides) {
  if (id in overrides) return overrides[id];
  return BIND_ACTIONS.find((action) => action.id === id)?.combo ?? '';
}

export function comboFromEvent(event) {
  if (!event.code || MODIFIER_CODES.has(event.code)) return null;
  const parts = [];
  if (event.ctrlKey || event.metaKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  parts.push(event.code);
  return parts.join('+');
}

export function matchesBind(event, id, overrides, { ignoreShift = false } = {}) {
  const want = bindOf(id, overrides);
  if (!want) return false;
  let have = comboFromEvent(event);
  if (!have) return false;
  if (ignoreShift && !want.split('+').includes('Shift')) have = have.replace('Shift+', '');
  return have === want;
}

export function formatCombo(combo) {
  if (!combo) return 'Не задано';
  return combo
    .split('+')
    .map((part) => {
      if (NAMES[part]) return NAMES[part];
      if (part.startsWith('Key')) return part.slice(3);
      if (part.startsWith('Digit')) return part.slice(5);
      return part;
    })
    .join(' + ');
}

export function findConflict(id, combo, overrides) {
  const self = BIND_ACTIONS.find((action) => action.id === id);
  return BIND_ACTIONS.find(
    (action) =>
      action.id !== id &&
      bindOf(action.id, overrides) === combo &&
      (action.scope === self.scope || action.scope === 'global' || self.scope === 'global'),
  );
}
