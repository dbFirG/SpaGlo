export const NAV_ITEMS = [
  { id: 'library', label: 'Библиотека' },
  { id: 'queue', label: 'Очередь' },
  { id: 'wallpaper', label: 'Обои' },
  { id: 'settings', label: 'Настройки', locked: true },
];

export const CHOICES = {
  side: [
    { id: 'left', label: 'Слева' },
    { id: 'right', label: 'Справа' },
  ],
  player: [
    { id: 'bottom', label: 'Снизу' },
    { id: 'top', label: 'Сверху' },
  ],
  sideWidth: [
    { id: 'narrow', label: 'Узкая', value: 210 },
    { id: 'normal', label: 'Обычная', value: 250 },
    { id: 'wide', label: 'Широкая', value: 300 },
  ],
  density: [
    { id: 'tight', label: 'Плотно', gap: 6, nav: 34 },
    { id: 'normal', label: 'Обычно', gap: 12, nav: 40 },
    { id: 'roomy', label: 'Свободно', gap: 20, nav: 46 },
  ],
  rows: [
    { id: 'dense', label: 'Низкие', value: 36 },
    { id: 'normal', label: 'Обычные', value: 46 },
    { id: 'roomy', label: 'Высокие', value: 60 },
  ],
  titleSize: [
    { id: 'small', label: 'Меньше', value: 26 },
    { id: 'normal', label: 'Обычный', value: 34 },
    { id: 'large', label: 'Больше', value: 46 },
  ],
};

export const TOGGLES = [
  { key: 'playlists', group: 'Боковая панель', label: 'Плейлисты' },
  { key: 'colAlbum', group: 'Список треков', label: 'Колонка «Альбом»' },
  { key: 'colTime', group: 'Список треков', label: 'Колонка «Время»' },
  { key: 'colAdd', group: 'Список треков', label: 'Кнопка «В очередь» у трека' },
  { key: 'pCover', group: 'Плеер', label: 'Обложка' },
  { key: 'pShuffle', group: 'Плеер', label: 'Перемешать' },
  { key: 'pRepeat', group: 'Плеер', label: 'Повтор' },
  { key: 'pVolume', group: 'Плеер', label: 'Громкость' },
];

export const LAYOUT_DEFAULT = Object.freeze({
  side: 'left',
  player: 'bottom',
  sideWidth: 'normal',
  density: 'normal',
  rows: 'normal',
  titleSize: 'normal',
  navOrder: NAV_ITEMS.map((item) => item.id),
  navHidden: [],
  playlists: true,
  colAlbum: true,
  colTime: true,
  colAdd: true,
  pCover: true,
  pShuffle: true,
  pRepeat: true,
  pVolume: true,
});

const has = (list, id) => list.some((item) => item.id === id);

export function normalizeLayout(raw) {
  const layout = { ...LAYOUT_DEFAULT, navOrder: [...LAYOUT_DEFAULT.navOrder], navHidden: [] };
  if (!raw || typeof raw !== 'object') return layout;
  for (const key of Object.keys(CHOICES)) {
    if (has(CHOICES[key], raw[key])) layout[key] = raw[key];
  }
  for (const toggle of TOGGLES) {
    if (typeof raw[toggle.key] === 'boolean') layout[toggle.key] = raw[toggle.key];
  }
  if (Array.isArray(raw.navOrder)) {
    const seen = raw.navOrder.filter((id, index) => has(NAV_ITEMS, id) && raw.navOrder.indexOf(id) === index);
    const rest = NAV_ITEMS.map((item) => item.id).filter((id) => !seen.includes(id));
    layout.navOrder = [...seen, ...rest];
  }
  if (Array.isArray(raw.navHidden)) {
    layout.navHidden = raw.navHidden.filter((id) => has(NAV_ITEMS, id) && !NAV_ITEMS.find((item) => item.id === id).locked);
  }
  return layout;
}

const valueOf = (key, id) => CHOICES[key].find((item) => item.id === id);

export function applyLayout(layout, { onRowHeight } = {}) {
  const root = document.documentElement;
  root.dataset.side = layout.side;
  root.dataset.playerPos = layout.player;
  const width = valueOf('sideWidth', layout.sideWidth).value;
  const density = valueOf('density', layout.density);
  const rows = valueOf('rows', layout.rows).value;
  root.style.setProperty('--side-w', `${width}px`);
  root.style.setProperty('--gap-ui', `${density.gap}px`);
  root.style.setProperty('--nav-h', `${density.nav}px`);
  root.style.setProperty('--row-height', `${rows}px`);
  root.style.setProperty('--title-size', `${valueOf('titleSize', layout.titleSize).value}px`);

  for (const item of document.querySelectorAll('.nav-item')) {
    const id = item.dataset.view;
    item.style.order = String(layout.navOrder.indexOf(id));
    item.hidden = layout.navHidden.includes(id);
  }
  const section = document.querySelector('.side-section');
  if (section) section.hidden = !layout.playlists;

  root.dataset.cAlbum = layout.colAlbum ? 'on' : 'off';
  root.dataset.cTime = layout.colTime ? 'on' : 'off';
  root.dataset.cAdd = layout.colAdd ? 'on' : 'off';
  root.dataset.pCover = layout.pCover ? 'on' : 'off';
  root.dataset.pShuffle = layout.pShuffle ? 'on' : 'off';
  root.dataset.pRepeat = layout.pRepeat ? 'on' : 'off';
  root.dataset.pVolume = layout.pVolume ? 'on' : 'off';

  const columns = ['36px', 'minmax(0, 2.2fr)', 'minmax(0, 1.5fr)'];
  if (layout.colAlbum) columns.push('minmax(0, 1.5fr)');
  if (layout.colAdd) columns.push('34px');
  if (layout.colTime) columns.push('52px');
  document.getElementById('tracks')?.style.setProperty('--cols', columns.join(' '));

  onRowHeight?.(rows);
}
