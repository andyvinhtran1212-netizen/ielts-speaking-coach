/**
 * Shared WCAG 2.x color parsing, alpha blending, and contrast helpers for
 * browser and theme tests (SKILL-TOKENS-DARK-1).
 */

function parseCssColor(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError(`Expected CSS color string, got ${typeof raw}`);
  }
  const value = raw.trim();
  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return { r, g, b, a };
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }

  const srgbMatch = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i.exec(value);
  if (srgbMatch) {
    return {
      r: Number(srgbMatch[1]) * 255,
      g: Number(srgbMatch[2]) * 255,
      b: Number(srgbMatch[3]) * 255,
      a: srgbMatch[4] === undefined ? 1 : Number(srgbMatch[4]),
    };
  }

  const rgbMatch = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(value);
  if (rgbMatch) {
    let a = 1;
    if (rgbMatch[4] !== undefined) {
      a = rgbMatch[4].endsWith('%') ? Number(rgbMatch[4].slice(0, -1)) / 100 : Number(rgbMatch[4]);
    }
    return {
      r: Number(rgbMatch[1]),
      g: Number(rgbMatch[2]),
      b: Number(rgbMatch[3]),
      a,
    };
  }

  throw new Error(`Unsupported CSS color format: ${raw}`);
}

function toColorObject(color) {
  if (typeof color === 'string') return parseCssColor(color);
  if (Array.isArray(color)) {
    return { r: color[0], g: color[1], b: color[2], a: color[3] ?? 1 };
  }
  return { r: color.r, g: color.g, b: color.b, a: color.a ?? 1 };
}

function blendOver(foreground, background) {
  const fg = toColorObject(foreground);
  const bg = toColorObject(background);
  const alpha = Math.max(0, Math.min(1, fg.a));
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function linearizeChannel(channel255) {
  const normalized = channel255 / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : ((normalized + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color) {
  const { r, g, b } = toColorObject(color);
  return (
    0.2126 * linearizeChannel(r)
    + 0.7152 * linearizeChannel(g)
    + 0.0722 * linearizeChannel(b)
  );
}

function contrastRatio(foreground, background) {
  const bg = toColorObject(background);
  const fgRaw = toColorObject(foreground);
  const fg = fgRaw.a < 1 ? blendOver(fgRaw, bg) : fgRaw;
  const lumA = relativeLuminance(fg);
  const lumB = relativeLuminance(bg);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

module.exports = {
  blendOver,
  contrastRatio,
  parseCssColor,
  relativeLuminance,
};
