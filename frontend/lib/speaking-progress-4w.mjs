// SPK-PROGRESS-4W-1 (D-369): pure model for the Speaking "4 tuần qua" card.
// Reads GET /api/speaking/progress-4w; the backend returns null for a week
// below the threshold (2 sittings for a band, 5 Part 2–3 answers for pace),
// never 0, so a missing week is a gap, not a drop.

export const PROGRESS_METRICS = /** @type {const} */ ([
  { key: 'band_p', label: 'Phát âm', kind: 'band' },
  { key: 'band_fc', label: 'Độ trôi chảy', kind: 'band' },
  { key: 'wpm', label: 'Tốc độ nói', kind: 'wpm' },
]);

export const BAND_CHANGE_STEP = 0.5;
export const WPM_CHANGE_STEP = 10;

/** @param {unknown} value */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Nearest half band, as IELTS reports it. @param {number} value */
export function roundHalfBand(value) {
  return Math.round(value * 2) / 2;
}

/** @param {number} value */
export function formatBand(value) {
  return roundHalfBand(value).toFixed(1);
}

/**
 * One value per week (oldest first), null where the week has no data.
 * @param {unknown} payload @param {string} key
 * @returns {(number | null)[]}
 */
export function metricSeries(payload, key) {
  const weeks = payload && typeof payload === 'object' && Array.isArray(/** @type {any} */ (payload).weeks)
    ? /** @type {any} */ (payload).weeks
    : [];
  return weeks.map((/** @type {any} */ week) => finite(week && week[key]));
}

/** @param {(number | null)[]} series */
export function dataWeekCount(series) {
  return series.filter((value) => value !== null).length;
}

/**
 * True when at least one metric has two weeks with data; otherwise the card
 * shows its empty state instead of three "Chưa đủ bài" rows.
 * @param {unknown} payload
 */
export function hasAnyTrend(payload) {
  return PROGRESS_METRICS.some(({ key }) => dataWeekCount(metricSeries(payload, key)) >= 2);
}

/**
 * Plain-language summary comparing the first and last week WITH data.
 * Bands: a change of >= 0.5 is "tăng/giảm", otherwise "giữ quanh". Pace:
 * >= 10 words/min is "nói nhanh/chậm hơn", otherwise "giữ quanh"; never
 * praise or blame speed. Null when fewer than two weeks have data.
 * @param {'band' | 'wpm'} kind @param {(number | null)[]} series
 * @returns {string | null}
 */
export function metricSummaryText(kind, series) {
  const points = series.filter((value) => value !== null);
  if (points.length < 2) return null;
  const first = /** @type {number} */ (points[0]);
  const last = /** @type {number} */ (points[points.length - 1]);
  // The API rounds to 2 decimals; without this 8.2 - 7.7 is 0.4999… and a real
  // half-band rise would read "giữ quanh".
  const delta = Math.round((last - first) * 100) / 100;
  if (kind === 'band') {
    if (Math.abs(delta) >= BAND_CHANGE_STEP) {
      return delta > 0
        ? `tăng từ ${formatBand(first)} lên ${formatBand(last)}`
        : `giảm từ ${formatBand(first)} xuống ${formatBand(last)}`;
    }
    return `giữ quanh ${formatBand(last)}`;
  }
  const from = Math.round(first);
  const to = Math.round(last);
  if (Math.abs(delta) >= WPM_CHANGE_STEP) {
    return `nói ${delta > 0 ? 'nhanh' : 'chậm'} hơn (từ ${from} ${delta > 0 ? 'lên' : 'xuống'} ${to} từ/phút)`;
  }
  return `giữ quanh ${to} từ/phút`;
}

/**
 * SVG geometry for a small line chart. Each run of consecutive weeks with
 * data becomes its own polyline, so a missing week stays a gap; `xs` and
 * `points` keep one entry per week (point null for a gap) for the dots.
 * @param {(number | null)[]} series
 * @param {{ width?: number, height?: number, pad?: number, minSpan?: number }} [options]
 */
export function chartGeometry(series, options = {}) {
  const width = options.width ?? 160;
  const height = options.height ?? 48;
  const pad = options.pad ?? 6;
  const minSpan = options.minSpan ?? 1;
  const step = series.length > 1 ? (width - 2 * pad) / (series.length - 1) : 0;
  const xs = series.map((_, index) => Math.round((pad + index * step) * 10) / 10);
  const values = series.filter((value) => value !== null);
  if (!values.length) return { width, height, xs, points: series.map(() => null), segments: [] };
  let low = Math.min(.../** @type {number[]} */ (values));
  let high = Math.max(.../** @type {number[]} */ (values));
  if (high - low < minSpan) {
    const middle = (high + low) / 2;
    low = middle - minSpan / 2;
    high = middle + minSpan / 2;
  }
  const points = series.map((value, index) => (value === null ? null : {
    x: xs[index],
    y: Math.round((pad + (1 - (value - low) / (high - low)) * (height - 2 * pad)) * 10) / 10,
  }));
  /** @type {{ x: number, y: number }[][]} */
  const segments = [];
  /** @type {{ x: number, y: number }[]} */
  let run = [];
  for (const point of points) {
    if (point) {
      run.push(point);
    } else {
      if (run.length > 1) segments.push(run);
      run = [];
    }
  }
  if (run.length > 1) segments.push(run);
  return { width, height, xs, points, segments };
}

/** @param {'band' | 'wpm'} kind @param {number | null} value */
export function formatMetricValue(kind, value) {
  if (value === null) return '—';
  return kind === 'band' ? formatBand(value) : `${Math.round(value)} từ/phút`;
}
