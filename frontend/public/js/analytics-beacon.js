/**
 * frontend/js/analytics-beacon.js — Sprint 17.4 (Direction D) + ORDER-SOURCE-UTM-1 (D-306)
 *
 * Fire-and-forget `page_view` beacon, fired once per document route. Reuses
 * window.api.post, which attaches the Bearer token when the visitor is logged in
 * (the backend then attributes user_id; anonymous visitors record user_id=NULL).
 * Silent on ANY failure — tracking must never affect the page (Pattern #29).
 *
 * ORDER-SOURCE-UTM-1 (D-306):
 *   - Admin paths never emit beacons.
 *   - Only sanitized utm_source/medium/campaign/term/content ([A-Za-z0-9_.-], <=64)
 *     are recorded; fbclid/gclid/other query params are dropped.
 *   - Referrer records hostname only (never full URL/query).
 *   - `first_touch` ({utm, ref_host, at}) is kept in localStorage['aver.ft'] for 30 days
 *     without overwriting while valid.
 *   - `visitor_id` (localStorage['aver.vid'], 30 days) is sent as top-level `session_id`
 *     ONLY when the visitor is NOT signed in (when signed in, `session_id` is omitted).
 *
 * Install: add `<script src="/js/analytics-beacon.js" defer></script>` after
 * api.js on a page. NOT installed on admin pages (avoids counting admin's own
 * navigation as foot traffic).
 */
(function () {
  'use strict';

  // Q-89 — ES5 copy of lib/telemetry-target.mjs. An unconfigured local/dev
  // build (runtime-config apiBase=null) served on a non-loopback host gets the
  // production API from api.js's hostname fallback; page_view must not follow
  // it. A production target needs a production build or the production site.
  var PRODUCTION_API_HOST = 'ielts-speaking-coach-production.up.railway.app';
  var PRODUCTION_SITE_HOSTS = ['averlearning.com', 'www.averlearning.com'];
  var FIRST_TOUCH_KEY = 'aver.ft';
  var VISITOR_ID_KEY = 'aver.vid';
  var TTL_MS = 30 * 24 * 60 * 60 * 1000;
  var UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

  function allowsTarget(base) {
    if (!base) return false;
    if (String(base).indexOf(PRODUCTION_API_HOST) === -1) return true;
    var rc = window.__AVER_RUNTIME_CONFIG__ || {};
    var host = String((window.location && window.location.hostname) || '').toLowerCase();
    return rc.environment === 'production' || PRODUCTION_SITE_HOSTS.indexOf(host) !== -1;
  }

  function isAdminPath(p) {
    return /^\/(?:admin(?:\/|$|\.html$)|pages\/admin(?:\/|$))/i.test(String(p || ''));
  }

  function sanitizeUtmValue(raw) {
    if (raw == null) return '';
    return String(raw).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
  }

  function parseUtm(search) {
    var s = String(search || '');
    if (!s || s === '?') return null;
    if (s.charAt(0) === '?') s = s.slice(1);
    var parts = s.split('&');
    var out = {};
    var count = 0;
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i];
      if (!part) continue;
      var eq = part.indexOf('=');
      if (eq === -1) continue;
      var rawKey = part.slice(0, eq);
      var rawVal = part.slice(eq + 1);
      var key;
      var val;
      try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch (e) { continue; }
      if (UTM_KEYS.indexOf(key) === -1) continue;
      try { val = decodeURIComponent(rawVal.replace(/\+/g, ' ')); } catch (e) { continue; }
      var cleaned = sanitizeUtmValue(val);
      if (!cleaned) continue;
      out[key] = cleaned;
      count += 1;
    }
    return count > 0 ? out : null;
  }

  function extractRefHost(raw) {
    if (!raw) return '';
    var s = String(raw).replace(/^\s+|\s+$/g, '');
    if (!/^https?:\/\//i.test(s)) return '';
    try {
      if (typeof URL === 'function') {
        return String(new URL(s).hostname || '').toLowerCase();
      }
    } catch (e) { /* fallback below */ }
    var m = s.match(/^https?:\/\/([^/?#:]+)/i);
    return m ? m[1].toLowerCase() : '';
  }

  function parseAtMs(at) {
    if (typeof at === 'number' && isFinite(at)) return at;
    if (typeof at === 'string' && at) {
      var ms = Date.parse(at);
      return isFinite(ms) ? ms : NaN;
    }
    return NaN;
  }

  function getStorage() {
    try {
      return window.localStorage || null;
    } catch (e) {
      return null;
    }
  }

  function isValidEntry(entry, now) {
    if (!entry || typeof entry !== 'object') return false;
    var atMs = parseAtMs(entry.at);
    if (!isFinite(atMs)) return false;
    if (atMs > now + TTL_MS) return false;
    return now - atMs < TTL_MS;
  }

  function recordFirstTouch(utm, refHost, currentHost, now) {
    var storage = getStorage();
    if (!storage) return;
    try {
      var existingRaw = storage.getItem(FIRST_TOUCH_KEY);
      if (existingRaw) {
        var existing = JSON.parse(existingRaw);
        if (isValidEntry(existing, now)) return;
      }
    } catch (e) {
      // Corrupt or unreadable entry; fall through to attempt fresh write.
    }
    var extHost = refHost && refHost !== String(currentHost || '').toLowerCase() ? refHost : '';
    if (!utm && !extHost) return;
    try {
      storage.setItem(FIRST_TOUCH_KEY, JSON.stringify({
        utm: utm || null,
        ref_host: extHost,
        at: new Date(now).toISOString(),
      }));
    } catch (e) { /* private mode / quota */ }
  }

  function newVisitorId(now) {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (e) { /* fallback below */ }
    return 'v-' + now + '-' + Math.random().toString(36).slice(2, 10);
  }

  function getOrCreateVisitorId(now) {
    var storage = getStorage();
    if (!storage) return null;
    try {
      var existingRaw = storage.getItem(VISITOR_ID_KEY);
      if (existingRaw) {
        var existing = JSON.parse(existingRaw);
        if (isValidEntry(existing, now) && typeof existing.id === 'string' && existing.id) {
          return existing.id;
        }
      }
    } catch (e) { /* fall through */ }
    var id = newVisitorId(now);
    try {
      storage.setItem(VISITOR_ID_KEY, JSON.stringify({
        id: id,
        at: new Date(now).toISOString(),
      }));
      return id;
    } catch (e) {
      return null;
    }
  }

  function hasStoredSupabaseSession() {
    var storage = getStorage();
    if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') {
      return false;
    }
    try {
      for (var i = 0; i < storage.length; i += 1) {
        var k = storage.key(i);
        if (!k || !/^sb-.*-auth-token$/i.test(k)) continue;
        var raw = storage.getItem(k);
        if (!raw) continue;
        var parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (parseErr) {
          // Non-empty unparseable auth token: fail closed (treat as signed in).
          return true;
        }
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.access_token === 'string' && parsed.access_token) return true;
          if (parsed.currentSession && typeof parsed.currentSession.access_token === 'string' && parsed.currentSession.access_token) {
            return true;
          }
        }
      }
    } catch (e) {
      // Fail closed on unexpected storage read errors.
      return true;
    }
    return false;
  }

  function sendPayload(path, eventData, signedIn, now) {
    var payload = {
      event_name: 'page_view',
      event_data: eventData,
    };
    if (!signedIn) {
      var vid = getOrCreateVisitorId(now);
      if (vid) payload.session_id = vid;
    }
    window.api.post('/api/analytics/events', payload).catch(function () { /* best-effort */ });
  }

  // `analytics-beacon.js` vẫn tự bắn đúng một lần trên trang Legacy. Native
  // App Router gọi lại hàm công khai này khi pathname đổi; chốt theo pathname
  // ngăn Strict Mode / onReady bắn trùng nhưng vẫn cho phép A → B → A được ghi
  // thành ba lượt điều hướng thật.
  function fire() {
    try {
      window.aver = window.aver || {};
      if (!(window.api && typeof window.api.post === 'function')) return;
      if (!allowsTarget(window.api.base)) return;
      var path = location.pathname;
      if (isAdminPath(path)) return;
      if (window.aver._lastPageViewPath === path) return;
      window.aver._pageViewSent = true;
      window.aver._lastPageViewPath = path;

      var now = Date.now();
      var utm = parseUtm(location.search);
      var refHost = extractRefHost(document.referrer || '');
      recordFirstTouch(utm, refHost, location.hostname, now);

      // ADR-012 migration tags: which stack rendered the page + which
      // release served it (cutover-dashboard denominator). Best-effort.
      var impl = 'legacy';
      var release = null;
      try {
        impl = (typeof window.__next_f !== 'undefined') ? 'next' : 'legacy';
        release = (window.__AVER_RUNTIME_CONFIG__ || {}).release || null;
      } catch (e) { /* tags must never block the beacon */ }

      var eventData = {
        path: path,
        referrer: refHost,
        vw: window.innerWidth || 0,
        implementation: impl,
        release: release,
      };
      if (utm) eventData.utm = utm;

      var sb = null;
      try {
        if (typeof window.getSupabase === 'function') sb = window.getSupabase();
      } catch (e) {
        sb = null;
      }
      if (sb && sb.auth && typeof sb.auth.getSession === 'function') {
        sb.auth.getSession().then(
          function (res) {
            var signedIn = (!res || Boolean(res.error) || !res.data)
              ? true
              : Boolean(res.data.session && res.data.session.access_token);
            try { sendPayload(path, eventData, signedIn, now); } catch (e) { /* best-effort */ }
          },
          function () {
            // Fail closed: omit session_id if auth lookup fails.
            try { sendPayload(path, eventData, true, now); } catch (e) { /* best-effort */ }
          }
        );
        return;
      }

      sendPayload(path, eventData, hasStoredSupabaseSession(), now);
    } catch (e) { /* never affect the page */ }
  }

  window.aver = window.aver || {};
  window.aver.trackPageView = fire;

  // Review PR 887 — 'interactive' CŨNG phải chờ. Script `defer` chạy khi
  // readyState đã là 'interactive', tức TRƯỚC sự kiện DOMContentLoaded. Trang
  // nào gọi `initSupabase` trong một listener DOMContentLoaded (profile.html
  // làm vậy để chắc chắn có `createClient`) thì beacon bắn sớm hơn init, phiên
  // đăng nhập chưa sẵn, và page_view rơi vào CSDL với `user_id = NULL` — khách
  // đã đăng nhập bị đếm thành ẩn danh. Đây là lỗi DỮ LIỆU, không chỉ thứ tự:
  // baseline exposure của route authed sẽ sai ngay từ đầu.
  //
  // Listener của trang được đăng ký lúc parse (inline), còn listener này đăng
  // ký muộn hơn, nên chạy SAU init — đúng thứ tự cần.
  if (document.readyState === 'loading' || document.readyState === 'interactive') {
    document.addEventListener('DOMContentLoaded', fire);
  } else {
    fire();
  }
})();
