import { allowsTelemetryTarget } from './telemetry-target.mjs';

export const FIRST_TOUCH_STORAGE_KEY = 'aver.ft';
export const VISITOR_ID_STORAGE_KEY = 'aver.vid';
export const ATTRIBUTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ALLOWED_UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

const UTM_STRIP_RE = /[^A-Za-z0-9_.-]/g;
const ADMIN_PATH_RE = /^\/(?:admin(?:\/|$|\.html$)|pages\/admin(?:\/|$))/i;

export function isAdminPath(pathname) {
  return ADMIN_PATH_RE.test(String(pathname || ''));
}

export function sanitizeUtmValue(raw) {
  if (raw == null) return '';
  return String(raw).replace(UTM_STRIP_RE, '').slice(0, 64);
}

export function sanitizeUtmMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  for (const key of ALLOWED_UTM_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const cleaned = sanitizeUtmValue(raw[key]);
    if (!cleaned) continue;
    out[key] = cleaned;
    count += 1;
  }
  return count > 0 ? out : null;
}

export function extractReferrerHost(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  if (!/^https?:\/\//i.test(str)) return '';
  try {
    return String(new URL(str).hostname || '').toLowerCase();
  } catch {
    const m = str.match(/^https?:\/\/([^/?#:]+)/i);
    return m ? m[1].toLowerCase() : '';
  }
}

function parseTimestamp(at) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (typeof at === 'string' && at) {
    const parsed = Date.parse(at);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

export function readStoredFirstTouch(storage, now = Date.now()) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  try {
    const raw = storage.getItem(FIRST_TOUCH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const atMs = parseTimestamp(parsed.at);
    if (!Number.isFinite(atMs) || atMs > now + ATTRIBUTION_TTL_MS || now - atMs >= ATTRIBUTION_TTL_MS) {
      return null;
    }
    const utm = sanitizeUtmMap(parsed.utm);
    const refHost = typeof parsed.ref_host === 'string'
      ? parsed.ref_host.trim().toLowerCase().slice(0, 253)
      : '';
    if (!utm && !refHost) return null;
    return {
      utm,
      ref_host: refHost,
      at: new Date(atMs).toISOString(),
    };
  } catch {
    return null;
  }
}

export function buildEnrollOrderCreatedPayload(productSlug, storage, now = Date.now()) {
  if (typeof productSlug !== 'string' || !productSlug.trim()) return null;
  return {
    event_name: 'enroll_order_created',
    event_data: {
      product_slug: productSlug.trim().slice(0, 128),
      first_touch: readStoredFirstTouch(storage, now),
    },
  };
}

export function sendEnrollOrderCreated(productSlug, win = typeof window !== 'undefined' ? window : undefined) {
  try {
    if (!win || !win.api) return;
    if (typeof win.api.postWith !== 'function' && typeof win.api.post !== 'function') return;
    const rc = win.__AVER_RUNTIME_CONFIG__ || {};
    const hostname = String((win.location && win.location.hostname) || '');
    const pathname = String((win.location && win.location.pathname) || '');
    if (isAdminPath(pathname)) return;
    if (!allowsTelemetryTarget(win.api.base, { environment: rc.environment, hostname })) return;
    let storage = null;
    try {
      storage = win.localStorage || null;
    } catch {
      storage = null;
    }
    const payload = buildEnrollOrderCreatedPayload(productSlug, storage);
    if (!payload) return;
    const req = typeof win.api.postWith === 'function'
      ? win.api.postWith('/api/analytics/events', payload, undefined, { noRedirect: true, keepalive: true })
      : win.api.post('/api/analytics/events', payload);
    Promise.resolve(req).catch(() => {});
  } catch {
    // Telemetry must never break enrollment.
  }
}
