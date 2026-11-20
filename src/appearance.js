export const ACCENTS = [
  { id: 'white', name: 'Белый', value: '#ffffff' },
  { id: 'blue', name: 'Голубой', value: '#7fb2ff' },
  { id: 'green', name: 'Зелёный', value: '#6ee7a8' },
  { id: 'pink', name: 'Розовый', value: '#ff86cc' },
  { id: 'amber', name: 'Янтарный', value: '#ffc857' },
  { id: 'violet', name: 'Фиолетовый', value: '#b49bff' },
];

export const BACKGROUNDS = [
  { id: 'black', name: 'Чёрный', value: '#000000' },
  { id: 'graphite', name: 'Графит', value: '#0f0f11' },
  { id: 'navy', name: 'Ночной синий', value: '#070b14' },
  { id: 'forest', name: 'Тёмный зелёный', value: '#060e0a' },
];

export const ZOOMS = [0.9, 1, 1.1, 1.25];

export const RADII = {
  sharp: { name: 'Острые', value: '0px' },
  normal: { name: 'Обычные', value: '8px' },
  round: { name: 'Круглые', value: '16px' },
};

export const DEFAULT_UI = Object.freeze({
  accent: 'white',
  accentCustom: '#ff5a5f',
  bg: 'black',
  bgCustom: '#101820',
  zoom: 1,
  radius: 'normal',
  anim: true,
});

const isHex = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

function rgbOf(hex) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

export function luminance(hex) {
  const [r, g, b] = rgbOf(hex).map((channel) => {
    const v = channel / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function darkenBackground(hex, maxLuminance = 0.06) {
  let [r, g, b] = rgbOf(hex);
  let result = hex;
  for (let i = 0; i < 12 && luminance(result) > maxLuminance; i += 1) {
    r = Math.round(r * 0.85);
    g = Math.round(g * 0.85);
    b = Math.round(b * 0.85);
    result = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  }
  return result;
}

export function accentValue(ui) {
  return ui.accent === 'custom' ? ui.accentCustom : ACCENTS.find((item) => item.id === ui.accent).value;
}

export function backgroundValue(ui) {
  return ui.bg === 'custom' ? darkenBackground(ui.bgCustom) : BACKGROUNDS.find((item) => item.id === ui.bg).value;
}

export function normalizeUi(raw) {
  const ui = { ...DEFAULT_UI };
  if (!raw || typeof raw !== 'object') return ui;
  if (isHex(raw.accentCustom)) ui.accentCustom = raw.accentCustom.toLowerCase();
  if (isHex(raw.bgCustom)) ui.bgCustom = raw.bgCustom.toLowerCase();
  if (raw.accent === 'custom' || ACCENTS.some((item) => item.id === raw.accent)) ui.accent = raw.accent;
  if (raw.bg === 'custom' || BACKGROUNDS.some((item) => item.id === raw.bg)) ui.bg = raw.bg;
  if (ZOOMS.includes(raw.zoom)) ui.zoom = raw.zoom;
  if (raw.radius in RADII) ui.radius = raw.radius;
  if (typeof raw.anim === 'boolean') ui.anim = raw.anim;
  return ui;
}

export function applyUiStyles(ui) {
  const root = document.documentElement;
  const accent = accentValue(ui);
  root.style.setProperty('--accent-color', accent);
  root.style.setProperty('--on-accent', luminance(accent) > 0.4 ? '#000' : '#fff');
  root.style.setProperty('--bg', backgroundValue(ui));
  root.style.setProperty('--ui-radius', RADII[ui.radius].value);
  root.dataset.anim = ui.anim ? 'on' : 'off';
}
