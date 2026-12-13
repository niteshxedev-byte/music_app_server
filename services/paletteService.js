// Generates harmonic 6-color mesh gradient palettes for Apple Music backdrop

function stringToHue(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  return Math.abs(hash) % 360;
}

function hslToHex(h, s, l) {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = n => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
}

function generatePalette(seedString = 'bitchord') {
  const baseHue = stringToHue(seedString);
  const h1 = baseHue;
  const h2 = (baseHue + 25) % 360;
  const h3 = (baseHue + 50) % 360;
  const h4 = (baseHue + 200) % 360; // Complementary deep accent
  const h5 = (baseHue + 15) % 360;
  const h6 = (baseHue + 340) % 360;

  return [
    hslToHex(h1, 65, 22), // deep primary
    hslToHex(h2, 60, 31), // warm secondary
    hslToHex(h3, 58, 41), // mid highlight
    hslToHex(h4, 52, 10), // dark anchor
    hslToHex(h5, 50, 49), // vibrant glow
    hslToHex(h6, 58, 16), // deep shadow
  ];
}

const PRESET_PALETTES = {
  cream: ['#5A2518', '#7F361F', '#A84F2B', '#27120C', '#BD683D', '#3F1A10'],
  electronic: ['#0E3854', '#155E75', '#0891B2', '#0A2540', '#0284C7', '#164E63'],
  warm: ['#6B2D18', '#943E19', '#C25721', '#3B1309', '#D96E2E', '#4A1C0E'],
  purple: ['#3B0764', '#581C87', '#7E22CE', '#1E0533', '#A855F7', '#2E0854'],
  rose: ['#881337', '#9F1239', '#BE123C', '#4C0519', '#E11D48', '#5E0B22'],
  emerald: ['#064E3B', '#065F46', '#047857', '#022C22', '#059669', '#033B2D'],
};

module.exports = {
  generatePalette,
  PRESET_PALETTES,
};

