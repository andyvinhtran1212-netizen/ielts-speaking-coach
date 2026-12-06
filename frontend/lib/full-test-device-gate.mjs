/**
 * PHONEGATE-0081 (G11-T19): pure viewport gate for full tests.
 * Defaults to 768 CSS px (matching UIBASE-0056 / runtime-config.js) so phones
 * (< 768px) are blocked before creating attempts/sittings, while tablets (>= 768px)
 * and mini tests / section practice remain open.
 */

export const DEFAULT_FULL_TEST_MIN_VIEWPORT_PX = 768;
export const MIN_VALID_VIEWPORT_PX = 320;

function readGlobalRuntimeConfig() {
  return typeof globalThis !== 'undefined' ? globalThis.__AVER_RUNTIME_CONFIG__ : undefined;
}

/**
 * Resolve the configured minimum viewport width (integer CSS px >= 320),
 * falling back to 768 whenever config is missing or malformed.
 */
export function fullTestMinViewportPx(config = readGlobalRuntimeConfig()) {
  if (!config || typeof config !== 'object') return DEFAULT_FULL_TEST_MIN_VIEWPORT_PX;
  const raw = config.fullTestMinViewportPx;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_FULL_TEST_MIN_VIEWPORT_PX;
  const px = Math.floor(raw);
  return px >= MIN_VALID_VIEWPORT_PX ? px : DEFAULT_FULL_TEST_MIN_VIEWPORT_PX;
}

/** Measure CSS viewport width via `window.innerWidth` (matching `@media (min-width)`). */
export function measureViewportWidth(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win || typeof win !== 'object') return null;
  const width = win.innerWidth;
  return typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : null;
}

/** Decide whether a full-test entry is allowed or blocked for `{ width, min }`. */
export function fullTestEntryDecision({ width, min = DEFAULT_FULL_TEST_MIN_VIEWPORT_PX } = {}) {
  const threshold = fullTestMinViewportPx({ fullTestMinViewportPx: min });
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return 'blocked';
  return width >= threshold ? 'allowed' : 'blocked';
}

/** Bucket narrow viewport widths for `full_test_phone_blocked` analytics telemetry. */
export function fullTestWidthBucket(width) {
  if (typeof width !== 'number' || !Number.isFinite(width) || width < 360) return '<360';
  if (width <= 479) return '360-479';
  return '480-767';
}

/** Build the `/api/analytics/events` payload when a full-test launch is phone-blocked. */
export function fullTestPhoneBlockedEvent(surface, width) {
  return {
    event_name: 'full_test_phone_blocked',
    event_data: {
      surface,
      width_bucket: fullTestWidthBucket(width),
    },
  };
}
