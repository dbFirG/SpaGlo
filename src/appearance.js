export const ACCENTS = [
  { id: 'ios', name: 'Синий', value: '#0a84ff' },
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

export const GLASS_STYLES = [
  { id: 'clear', name: 'Чистое' },
  { id: 'frost', name: 'Морозное' },
  { id: 'tint', name: 'В цвет' },
  { id: 'smoke', name: 'Дымка' },
  { id: 'drop', name: 'Капля' },
];

export const ZOOMS = [0.9, 1, 1.1, 1.25];

export const RADII = {
  sharp: { name: 'Острые', value: '0px' },
  normal: { name: 'Обычные', value: '8px' },
  round: { name: 'Круглые', value: '16px' },
};

export const DEFAULT_UI = Object.freeze({
  accent: 'ios',
  accentCustom: '#ff5a5f',
  bg: 'black',
  bgCustom: '#101820',
  zoom: 1,
  radius: 'round',
  anim: true,
  animViews: true,
  animBlur: true,
  animFold: true,
  animZoom: true,
  animHover: true,
  animColor: true,
  adapt: false,
  glass: false,
  glassStyle: 'clear',
  compact: false,
  adaptAccent: true,
  adaptBg: true,
  adaptBlur: true,
  blurAmount: 60,
  blurOpacity: 0.4,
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
  for (const key of ['animViews', 'animBlur', 'animFold', 'animZoom', 'animHover', 'animColor']) {
    if (typeof raw[key] === 'boolean') ui[key] = raw[key];
  }
  if (typeof raw.adapt === 'boolean') ui.adapt = raw.adapt;
  if (typeof raw.glass === 'boolean') ui.glass = raw.glass;
  if (GLASS_STYLES.some((item) => item.id === raw.glassStyle)) ui.glassStyle = raw.glassStyle;
  if (typeof raw.compact === 'boolean') ui.compact = raw.compact;
  for (const key of ['adaptAccent', 'adaptBg', 'adaptBlur']) {
    if (typeof raw[key] === 'boolean') ui[key] = raw[key];
  }
  if (Number.isFinite(raw.blurAmount)) ui.blurAmount = Math.min(120, Math.max(10, Math.round(raw.blurAmount)));
  if (Number.isFinite(raw.blurOpacity)) ui.blurOpacity = Math.min(0.7, Math.max(0.1, raw.blurOpacity));
  return ui;
}

export function applyUiStyles(ui) {
  const root = document.documentElement;
  applyColors(accentValue(ui), backgroundValue(ui));
  root.style.setProperty('--ui-radius', RADII[ui.radius].value);
  root.style.setProperty('--blur-amount', `${ui.blurAmount}px`);
  root.style.setProperty('--blur-opacity', String(ui.blurOpacity));
  root.dataset.anim = ui.anim ? 'on' : 'off';
  root.dataset.animViews = ui.animViews ? 'on' : 'off';
  root.dataset.animBlur = ui.animBlur ? 'on' : 'off';
  root.dataset.animFold = ui.animFold ? 'on' : 'off';
  root.dataset.animZoom = ui.animZoom ? 'on' : 'off';
  root.dataset.animHover = ui.animHover ? 'on' : 'off';
  root.dataset.animColor = ui.animColor ? 'on' : 'off';
  root.dataset.glass = ui.glass ? 'on' : 'off';
  root.dataset.glassStyle = ui.glassStyle;
  root.dataset.sidebar = ui.compact ? 'compact' : 'full';
}

export function applyColors(accent, background) {
  const root = document.documentElement;
  root.style.setProperty('--accent-color', accent);
  root.style.setProperty('--on-accent', luminance(accent) > 0.18 ? '#000' : '#fff');
  root.style.setProperty('--bg', background);
}

function rgbToHsl([r, g, b]) {
  const red = r / 255;
  const green = g / 255;
  const blue = b / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  if (max === min) return [0, 0, lightness];
  const delta = max - min;
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let hue;
  if (max === red) hue = (green - blue) / delta + (green < blue ? 6 : 0);
  else if (max === green) hue = (blue - red) / delta + 2;
  else hue = (red - green) / delta + 4;
  return [hue / 6, saturation, lightness];
}

function hslToHex(h, s, l) {
  const channel = (n) => {
    const k = (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    const value = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * value).toString(16).padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

export function tintFromColor(rgb) {
  const [hue, saturation] = rgbToHsl(rgb);
  const colorful = saturation >= 0.14;
  return {
    accent: hslToHex(hue, colorful ? Math.max(saturation, 0.55) : 0, colorful ? 0.68 : 0.88),
    background: hslToHex(hue, colorful ? 0.4 : 0, 0.07),
  };
}
