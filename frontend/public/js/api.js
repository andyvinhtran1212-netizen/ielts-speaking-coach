// @ts-check
// api.js — loaded before the inline script, after supabase-js CDN
// Uses a private variable name (_sb) so it never collides with window.supabase
//
// Step-A typecheck pilot: the data methods carry `@template T` so a caller can
// flow a response type, e.g.
//   const codes = /** @type {AccessCodeOut[]} */ (await api.get('/admin/access-codes'));
// JSDoc only — 0 runtime change; the IIFE + window.api shape are untouched, and
// `tsc --noEmit` never emits. Delete tsconfig.json and this becomes inert.

(function () {
  // App Router owns the canonical ESM client and injects it before this
  // compatibility bridge loads. Retired HTML fixtures still take the UMD path
  // in initSupabase(), so the bridge remains rollback-safe while Next routes no
  // longer download or execute a second SDK runtime.
  var _sb = /** @type {any} */ (window).__AVER_SUPABASE_CLIENT__ || null;

  // ── Shared HTML escaper (audit 2026-07-03 C4) ─────────────────────────────
  // Canonical window.WC.escapeHtml — the single source every page-script uses
  // to escape untrusted text before innerHTML. Several modules (writing-*.js,
  // grammar.js, admin-*.js) already delegate to it with a local fallback; it was
  // documented as "defined in api.js" but never actually added, so a page that
  // forgot to define its own escaper had no safety net (the grammar.js `?q=` XSS,
  // audit S1). Defining it here — api.js loads on every authenticated page —
  // gives that net globally without touching 100+ HTML files. Escapes the five
  // HTML-significant characters; & first so later entities aren't double-escaped.
  window.WC = window.WC || {};
  if (typeof window.WC.escapeHtml !== 'function') {
    window.WC.escapeHtml = function (s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    };
  }

  // Generated runtime config (js/runtime-config.js, loaded before this file —
  // plan §7.1 / ADR-006). The committed copy is all-null ("unconfigured"), so
  // every non-Vercel context falls through to the legacy behavior below.
  // Vercel builds regenerate it per environment; config values win when set,
  // which is what keeps Preview/staging off the production origins.
  /** @type {{environment?: string|null, apiBase?: string|null, supabaseUrl?: string|null, supabaseAnonKey?: string|null, release?: string|null, gitRef?: string|null}} */
  var _RC = (typeof window !== 'undefined' && /** @type {any} */ (window).__AVER_RUNTIME_CONFIG__) || {};

  function initSupabase(url, anonKey) {
    // MỘT client cho mỗi trang. Trước bản này, mỗi lời gọi lại `createClient`
    // một lần nữa và ghi đè `_sb` — nghĩa là trang nào gọi hai lần sẽ có HAI
    // GoTrue client dùng CHUNG một khoá lưu trữ, tranh nhau làm mới token và
    // tranh nhau sự kiện đăng nhập giữa các tab. Client bị bỏ rơi vẫn sống.
    //
    // Trang legacy chỉ gọi một lần nên không lộ. Lỗi lộ ra khi đưa các module
    // `public/js/*` sang route Next: module tự gọi `initSupabase` ở đầu tệp,
    // còn `AuthedShell` cũng gọi ở `DOMContentLoaded` (Codex bắt ở #951).
    //
    // Vá ở ĐÂY chứ không ở từng trang: 108 chỗ gọi trong repo đều trỏ cùng một
    // dự án Supabase (đếm được), nên "lần đầu thắng" không đổi hành vi của ai.
    // Nếu lần đầu NÉM (ví dụ gọi không đối số khi `_RC` chưa cấu hình) thì `_sb`
    // vẫn rỗng và lần gọi sau có đối số thật vẫn dựng được client.
    if (_sb) return _sb;
    var injected = /** @type {any} */ (window).__AVER_SUPABASE_CLIENT__;
    if (injected) {
      _sb = injected;
      return _sb;
    }
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      var sdkReady = /** @type {any} */ (window).__AVER_SUPABASE_SDK_READY__;
      if (sdkReady && typeof sdkReady.then === 'function') {
        sdkReady.then(function () {
          if (!_sb) initSupabase(url, anonKey);
        }).catch(function (loadError) {
          try { console.error('[api] Supabase SDK fallback failed:', loadError); } catch {}
          try {
            var aver = /** @type {any} */ (window).aver;
            if (aver && typeof aver.reportError === 'function') {
              aver.reportError('Supabase SDK unavailable', {
                code: 'SUPABASE_SDK_UNAVAILABLE',
              });
            }
          } catch {}
        });
        return null;
      }
      var sdkError = new Error(
        'Supabase SDK unavailable: the browser bundle did not load before api.js initialization.'
      );
      /** @type {any} */ (sdkError).code = 'SUPABASE_SDK_UNAVAILABLE';
      throw sdkError;
    }
    // F06: no client on any page may use the implicit flow, which puts the
    // access token in the redirect URL. Next routes never reach this UMD
    // fallback (the runtime boundary injects its PKCE client, owned with the
    // /login exchange in lib/supabase-browser.ts); retired HTML pages keep
    // supabase-js URL detection, which exchanges their `?code=` callback.
    _sb = window.supabase.createClient(
      _RC.supabaseUrl || url,
      _RC.supabaseAnonKey || anonKey,
      { auth: { flowType: 'pkce' } }
    );
    return _sb;
  }

  function getSupabase() {
    return _sb;
  }

  var _API_BASE =
    _RC.apiBase ||
    (window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1'
      ? 'http://localhost:8000'
      : 'https://ielts-speaking-coach-production.up.railway.app');

  // Relative path prefix to the app root — works on both localhost and the deployed site.
  // pages/*.html are one level deep; index.html and admin.html are at root level.
  var _appRoot = /\/pages\/[^/]+$/.test(window.location.pathname) ? '../' : './';

  // Token của lần lấy gần nhất. Giữ lại CHỈ để phục vụ đường `keepalive` —
  // xem ghi chú ở `_apiRequest`.
  var _lastToken = null;
  // Chủ của `_lastToken`: lượt `keepalive` có nêu tài khoản được so với chủ của
  // đúng token nó sắp mang, không phải chờ (LESSON-FLUSH-ACCOUNT-1).
  var _lastTokenOwner = null;

  async function _getAuthToken() {
    if (!_sb) return null;
    var result = await _sb.auth.getSession();
    _lastToken = result.data.session ? result.data.session.access_token : null;
    _lastTokenOwner = _sessionOwnerFromResult(result);
    return _lastToken;
  }

  // Mirrors lib/admin-mfa-model.mjs (adminMfaUrl / ACCOUNT_INACTIVE_EVENT).
  function _toAdminMfa() {
    var loc = window.location;
    var here = loc.pathname || '/';
    if (here === '/admin/mfa' || here.indexOf('/admin/mfa/') === 0) return;
    var target = '/admin/mfa?next=' + encodeURIComponent(here + (loc.search || ''));
    if (typeof loc.replace === 'function') loc.replace(target);
    else loc.href = target;
  }

  async function _displacedDetail(response) {
    try {
      var body = await response.clone().json();
      var d = body && body.detail;
      return d && typeof d === 'object' && d.error_code === 'session_displaced' ? d : null;
    } catch (_) { return null; }
  }

  // Several calls can be refused at once: one announcement per page.
  var _displacedAnnounced = false;
  function _announceDisplaced(detail) {
    if (_displacedAnnounced) return;
    _displacedAnnounced = true;
    var claimed = false;
    var at = typeof detail.displaced_at === 'string' ? detail.displaced_at : null;
    try {
      claimed = !window.dispatchEvent(new CustomEvent('aver:session-displaced', {
        cancelable: true,
        detail: { displacedAt: at },
      }));
    } catch (_) { claimed = false; }
    if (claimed) return;
    var loc = window.location;
    if (typeof loc.replace === 'function') loc.replace('/login?notice=displaced');
    else loc.href = '/login?notice=displaced';
  }

  // Several calls can fail at once: one announcement per page. True = claimed.
  var _expiredAnnounced = false;
  function _announceExpired() {
    // Sticky only while the gate that claimed it is still mounted (it sets the marker);
    // if it goes away, the next 401 announces again and, unclaimed, redirects.
    if (_expiredAnnounced && /** @type {any} */ (window).__averSessionExpiredOpen) return true;
    var claimed = false;
    try {
      claimed = !window.dispatchEvent(new CustomEvent('aver:session-expired', { cancelable: true }));
    } catch (_) { claimed = false; }
    if (claimed) _expiredAnnounced = true;
    return claimed;
  }

  // ACCOUNTDATA-0100 FR-003 (ui-states.md): while a deletion is pending every
  // learner route but a few answers 403 `account_deletion_pending`. /account
  // shows the notice with "Huỷ yêu cầu xoá", so go there once per page. On
  // /account itself nothing moves: the page reads the request status first.
  var _deletionPendingRedirected = false;
  function _toDeletionPending() {
    if (_deletionPendingRedirected) return;
    var loc = window.location;
    if (!loc || loc.pathname === '/account') return;
    _deletionPendingRedirected = true;
    try {
      if (typeof loc.replace === 'function') loc.replace('/account');
      else loc.href = '/account';
    } catch (_) {}
  }

  function _announceInactive() {
    try { window.dispatchEvent(new CustomEvent('aver:account-inactive')); } catch (_) {}
  }

  // ADMINAAL2-0032 Amendment 1 (FR-020): a 403 `step_up_required` asks the
  // page for a fresh TOTP. AdminAccessGate claims the event (preventDefault)
  // and calls detail.resolve(true) once mfa.challenge + verify succeeded, or
  // resolve(false) when the dialog is closed. Unclaimed → false at once.
  // Concurrent refusals share one dialog. The pending promise is stored
  // BEFORE the event is dispatched: an unclaimed event settles synchronously,
  // and storing afterwards would pin an already-settled `false` for every
  // later refusal (no new event even once the gate has mounted).
  var _stepUpPending = null;
  function _requestStepUp(detail) {
    if (_stepUpPending) return _stepUpPending;
    var resolvePending;
    var pending = new Promise(function (resolve) { resolvePending = resolve; });
    _stepUpPending = pending;
    var settled = false;
    function done(ok) {
      if (settled) return;
      settled = true;
      if (_stepUpPending === pending) _stepUpPending = null;
      resolvePending(ok === true);
    }
    var claimed = false;
    try {
      claimed = !window.dispatchEvent(new CustomEvent('aver:admin-step-up-required', {
        cancelable: true,
        detail: { maxAgeSeconds: detail && detail.max_age_seconds, resolve: done },
      }));
    } catch (_) { claimed = false; }
    if (!claimed) done(false);
    return pending;
  }

  function _sessionOwnerFromResult(currentResult) {
    var currentSession = currentResult && currentResult.data && currentResult.data.session;
    return currentSession && currentSession.access_token && currentSession.user ? currentSession.user.id : null;
  }

  function _throwIfAborted(signal) {
    if (signal && signal.aborted) {
      if (signal.reason !== undefined) throw signal.reason;
      var abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
  }

  // Default deadline for learner and instructor calls so a request swallowed
  // by the network never leaves a page stuck on "saving" forever. Skips file
  // uploads, keepalive saves (no wait may be added before `fetch`), and admin
  // routes (/admin/ and /api/admin/) that may run long imports.
  // /instructor/ stays bounded. Selection is strictly by HTTP method:
  // POST = 300s, all other methods = 60s, opts.timeoutMs always wins.
  var _DEFAULT_DEADLINE_MS = 60000;
  var _POST_DEADLINE_MS = 300000;

  function _createRequestId() {
    try {
      return (window.crypto && typeof window.crypto.randomUUID === 'function')
        ? window.crypto.randomUUID()
        : 'fb-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    } catch (e) {
      return null;
    }
  }

  function _isAdminPath(path) {
    return typeof path === 'string'
      && (path.indexOf('/admin/') === 0 || path.indexOf('/api/admin/') === 0);
  }

  function _resolveDeadlineMs(method, opts) {
    if (opts && typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 && isFinite(opts.timeoutMs)) {
      return opts.timeoutMs;
    }
    return String(method || '').toUpperCase() === 'POST'
      ? _POST_DEADLINE_MS
      : _DEFAULT_DEADLINE_MS;
  }

  function _apiRequest(method, path, body, isFormData, extraHeaders, opts) {
    var own = opts && opts.signal;
    if (isFormData || (opts && opts.keepalive) || _isAdminPath(path)
        || typeof AbortController !== 'function' || typeof setTimeout !== 'function') {
      return _sendRequest(method, path, body, isFormData, extraHeaders, opts);
    }
    var requestId = (opts && opts._requestId) || _createRequestId();
    var stop = new AbortController();
    var bounded = {};
    if (opts) { for (var key in opts) bounded[key] = opts[key]; }
    bounded.signal = stop.signal;
    if (requestId) bounded._requestId = requestId;
    var forward = function () { stop.abort(own.reason); };
    if (own) { if (own.aborted) forward(); else own.addEventListener('abort', forward, { once: true }); }
    var deadlineMs = _resolveDeadlineMs(method, opts);
    var timer;
    var late = new Promise(function (_resolve, reject) {
      timer = setTimeout(function () {
        var err = /** @type {any} */ (new TypeError('Failed to fetch'));
        err.timeout = true;
        err.request_id = requestId;
        reject(err);
        stop.abort(err);
      }, deadlineMs);
    });
    var work = _sendRequest(method, path, body, isFormData, extraHeaders, bounded);
    var finish = function () { clearTimeout(timer); if (own) own.removeEventListener('abort', forward); };
    work.then(finish, finish);
    return Promise.race([work, late]);
  }

  async function _sendRequest(method, path, body, isFormData, extraHeaders, opts) {
    // Đường `keepalive` KHÔNG ĐƯỢC `await` trước khi gọi `fetch`.
    //
    // `keepalive` chỉ cứu được một request ĐÃ TỒN TẠI. Chờ lấy token trước là
    // nhường quyền cho trình duyệt: nó có thể dừng JS ngay sau `pagehide`, và
    // khi ấy `fetch` chưa bao giờ được tạo ra — lượt lưu lúc rời trang thành
    // trang trí. Sáu chỗ đang dùng `keepalive` đều dính, kể cả báo cáo tính
    // toàn vẹn của bài thi thử (codex cục bộ 05/08).
    //
    // Dùng token của lần lấy gần nhất. Token hết hạn thì request 401 và mất
    // đúng lượt ấy — vẫn hơn một request không bao giờ được tạo.
    // Renderer-affinity create protocol (migration 216). A page that loaded an
    // older api.js omits this marker and the backend atomically pins its new
    // sessions to Legacy. Current pages explicitly request an unclaimed row;
    // their stable Speaking player claims Legacy/Next before canonical reads.
    // Copy rather than mutate the caller's object so retry/debug state remains
    // exactly what the caller supplied.
    if (
      method === 'POST' && path === '/sessions' && !isFormData && body
      && typeof body === 'object' && !Array.isArray(body)
    ) {
      var versionedSessionBody = {};
      for (var bodyKey in body) versionedSessionBody[bodyKey] = body[bodyKey];
      versionedSessionBody.renderer_affinity_protocol = 'claim-v1';
      body = versionedSessionBody;
    }

    var token;
    if (opts && opts.assertSessionOwner && !(opts.keepalive && _lastToken !== null)) {
      // Bind owner and credential to one snapshot, immediately before dispatch.
      var sessionResult = _sb ? await _sb.auth.getSession() : null;
      var session = sessionResult && sessionResult.data && sessionResult.data.session;
      var owner = _sessionOwnerFromResult(sessionResult);
      opts.assertSessionOwner(owner);
      token = session.access_token;
      // Lượt `keepalive` sau đó phải mang token mới này, không phải token lúc mở trang.
      _lastToken = token;
      _lastTokenOwner = owner;
    } else {
      if (opts && opts.assertSessionOwner) opts.assertSessionOwner(_lastTokenOwner);
      token = (opts && opts.keepalive && _lastToken !== null)
        ? _lastToken
        : await _getAuthToken();
    }
    var headers = /** @type {Record<string, string>} */ ({});

    // ADR-012 §2 — correlation id browser → FastAPI (middleware echoes it;
    // header CORS-allowlisted; best-effort, never blocks a call). The SENT id
    // is what the backend logs under (middleware prefers the inbound header),
    // so failures below attach it to the thrown error — error-reporter then
    // ships it and the frontend report joins to the exact server log line.
    var requestId = (opts && opts._requestId) || _createRequestId();
    if (requestId) headers['X-Request-ID'] = requestId;
    // TASK B2 — admin opt-in to see staging E2E/QA test data (toggle in the
    // admin gate). The backend honours it only for admins on staging.
    try {
      if (window.localStorage.getItem('aver.showTestData') === '1') headers['X-Show-Test-Data'] = '1';
    } catch (e) { /* storage unavailable — keep the default view */ }
    if (token) headers['Authorization'] = 'Bearer ' + token;
    if (!isFormData) headers['Content-Type'] = 'application/json';
    // reading-access-tracking — optional per-call headers (e.g. the locked-test
    // X-Reading-Password gate, or the anonymous X-Reading-Anon capability
    // token). Merged last so callers can't drop auth.
    if (extraHeaders) { for (var k in extraHeaders) { if (extraHeaders[k] != null) headers[k] = extraHeaders[k]; } }

    var response;
    try {
      response = await fetch(_API_BASE + path, {
        method: method,
        headers: headers,
        body: isFormData ? body : body ? JSON.stringify(body) : null,
        // ADR-011 §2 (AUDIT F6): logout must be able to ABORT in-flight
        // requests — callers pass an AbortController signal via opts.signal
        // (getWith/patchWith/…). Undefined for the existing 4-arg helpers:
        // zero behaviour change unless a caller opts in.
        signal: (opts && opts.signal) || undefined,
        // DEBT-2026-07-22-D: a save fired from `pagehide` is normally killed
        // with the document. `keepalive` lets the browser finish it after the
        // page is gone, which is the whole point of the unload flush. Opt-in
        // per call (same shape as opts.signal) — no other caller is affected.
        keepalive: !!(opts && opts.keepalive) || undefined,
      });
    } catch (fetchErr) {
      // Network/CORS failure — tag the rejection with the id we SENT so an
      // unhandled-rejection report still correlates to this exact call.
      try { if (fetchErr && typeof fetchErr === 'object') /** @type {any} */ (fetchErr).request_id = requestId; } catch (_) {}
      throw fetchErr;
    }

    // reading-access-tracking B2 — anonymous (share-link) callers have NO
    // account; a 401 there must surface as a friendly error to the caller, not
    // a redirect to the login page. opts.noRedirect lets those calls fall
    // through to the throw path below. The default (authed) behaviour is
    // unchanged: bounce to login on 401.
    // A settled fetch can still reach this code after a view has cancelled it.
    var signal = opts && opts.signal;
    if (response.status === 401 && !(opts && opts.noRedirect) && !(signal && signal.aborted)) {
      // ENROLL-0060 G05-T20 (FR-052): another device took this learner's
      // session. Mirrors lib/auth/session-claim.mjs (SESSION_DISPLACED_EVENT /
      // DISPLACED_LOGIN_PATH). The AuthProvider claims the event, keeps the
      // page's drafts, signs out locally and goes to the 8c notice; unclaimed
      // (a page without the provider) → straight to that notice.
      var displaced = await _displacedDetail(response);
      // Re-check after awaiting the 401 body so a cancellation fired while
      // parsing cannot announce session_displaced or redirect.
      _throwIfAborted(signal);
      if (opts && opts.assertSessionOwner) {
        // Re-verify session ownership and abort state synchronously in the same
        // continuation right before emitting 401 side effects so a stale
        // response from an earlier account cannot displace/redirect the active one.
        var currentResult401 = (_sb && _sb.auth && typeof _sb.auth.getSession === 'function')
          ? await _sb.auth.getSession()
          : null;
        _throwIfAborted(signal);
        if (typeof opts.assertSessionOwner === 'function') {
          opts.assertSessionOwner(_sessionOwnerFromResult(currentResult401));
        }
      }
      if (displaced) {
        _announceDisplaced(displaced);
      } else {
        // The canonical login entry lives at the site root (/login). The
        // previous _appRoot+'login.html' build
        // resolved correctly for /pages/X.html but broke for any deeper
        // path (e.g. /pages/admin/listening/X.html → 404). Use an
        // absolute path so redirect works from any depth.
        // PUBLICSITE-0059 FR-018: the token ran out. A page with the learner shell
        // claims the announcement (saves the draft, opens the dialog that returns
        // here after sign-in); an unclaimed one keeps the old redirect.
        if (!_announceExpired()) window.location.href = '/login';
      }
      // 1126 PR 2 (D-1461): non-GET writes must reject on 401 so callers never
      // confuse the redirect/dialog return with a successful 204/null write.
      if (method === 'GET' && !(opts && opts.rejectUnauthorized)) return null;
      if (method !== 'GET' && !displaced) {
        var expDetail = null;
        var expCode = null;
        try {
          var expErr = await response.json();
          if (expErr && typeof expErr === 'object') {
            expDetail = expErr.detail || null;
            var expIsObj = expDetail && typeof expDetail === 'object';
            var expFields = expIsObj ? expDetail : expErr;
            if (typeof expFields.code === 'string') expCode = expFields.code;
          }
        } catch (_) {}
        var expThrown = /** @type {any} */ (new Error('Phiên đăng nhập đã hết hạn, nội dung chưa được lưu.'));
        expThrown.status = 401;
        expThrown.detail = expDetail;
        expThrown.code = expCode;
        expThrown.request_id = requestId;
        throw expThrown;
      }
    }

    if (!response.ok) {
      var err = {};
      try { err = await response.json(); } catch (_) {}
      // Sprint 14.2 — surface structured 422 detail bodies (e.g.
      // {code:'audio_too_short', part, duration_seconds, min_seconds})
      // to callers without forcing them to re-parse the message string.
      // Existing callers that read `error.message` keep working: if
      // detail is an object we coerce a readable summary; otherwise
      // we use the string verbatim.
      var detail   = err.detail;
      var isList   = Array.isArray(detail);
      var isObj    = detail && typeof detail === 'object' && !isList;
      // Exercise-book contract v1.3.1 §0: `{detail: "<text>", code, ...}` puts
      // the code (and the step-up fields) at the TOP level; older routes nest
      // them in an object detail. Read both, so either shape reaches the same
      // branches below and the caller gets `.code`.
      var fields   = isObj ? detail : err;
      var code     = fields.code;
      // 1163 / D-1521: on staff paths (/admin, /instructor), surface the
      // top-level Vietnamese `message` when FastAPI returns a 422 list detail.
      // Learner paths intentionally stay "HTTP 422" so learnerErrorMessage
      // keeps returning its existing friendly copy.
      var isStaffPath = typeof path === 'string' && /^\/(?:admin|instructor)(?:\/|\?|$)/.test(path);
      var staffListMessage = (isList && isStaffPath && typeof err.message === 'string' && err.message.trim())
        ? err.message.trim()
        : null;
      var message  = isObj
        ? (detail.message || 'HTTP ' + response.status)
        : (staffListMessage || (isList ? 'HTTP ' + response.status : (detail || 'HTTP ' + response.status)));
      var thrown   = /** @type {any} */ (new Error(message));
      thrown.status = response.status;
      thrown.detail = detail || null;
      thrown.code = (typeof code === 'string') ? code : null;
      thrown.reason = (typeof fields.reason === 'string') ? fields.reason : null;
      // ADR-012 §2 — join keys for error reports: the correlation id of THIS
      // call + the server's sanitizer ref when the 5xx body carries one.
      thrown.request_id = requestId;
      thrown.ref = (isObj && detail.ref) || null;
      // ADMINAAL2-0032 FR-013: an admin call refused for a missing second
      // factor goes to /admin/mfa (as 401 goes to /login); the page itself
      // is exempt so it can show its own state. An inactive staff 403 is
      // announced so an already-rendered admin page shows its denied state.
      // Both still throw, with .status/.detail, so no caller sees success.
      // PUBLICSITE-0059 FR-016 (frontend half; no backend returns this code yet):
      // a 503 `maintenance` means writes are paused. Say so once on `window` so the shell can show the maintenance screen; the call
      // still throws, so no caller sees success.
      if (response.status === 503 && code === 'maintenance') {
        try { window.dispatchEvent(new CustomEvent('aver:maintenance')); } catch (_) {}
      }
      if (response.status === 403 && !(opts && opts.noRedirect) && !(signal && signal.aborted)) {
        var isMfa = code === 'mfa_required';
        var isInactive = detail === 'Tài khoản chưa được kích hoạt';
        var isDeletionPending = !!(isObj && detail.error_code === 'account_deletion_pending');
        var isStepUp = code === 'step_up_required' && fields.reason !== 'new_factor_cooloff'
          && !(opts && (opts.keepalive || opts._stepUpResent));
        if (isMfa || isInactive || isDeletionPending || isStepUp) {
          if (opts && opts.assertSessionOwner) {
            var currentResult403 = (_sb && _sb.auth && typeof _sb.auth.getSession === 'function')
              ? await _sb.auth.getSession()
              : null;
            _throwIfAborted(signal);
            if (typeof opts.assertSessionOwner === 'function') {
              opts.assertSessionOwner(_sessionOwnerFromResult(currentResult403));
            }
          }
          if (isMfa) _toAdminMfa();
          else if (isInactive) _announceInactive();
          else if (isDeletionPending) _toDeletionPending();
          else if (await _requestStepUp(fields)) {
            _throwIfAborted(signal);
            var resendOpts = {};
            if (opts) { for (var optKey in opts) resendOpts[optKey] = opts[optKey]; }
            resendOpts._stepUpResent = true;
            return _apiRequest(method, path, body, isFormData, extraHeaders, resendOpts);
          }
        }
      }
      throw thrown;
    }

    // Empty-body responses (204 No Content, or a 200 with no payload) have
    // nothing to parse — calling response.json() on them throws "Unexpected end
    // of JSON input" (seen on DELETE revoke + remove-user, which return 204).
    // Read the body as text and only JSON.parse when there's something, so a
    // successful empty response resolves to null instead of a fake error toast.
    if (opts && typeof opts.onStatus === 'function') {
      try { opts.onStatus(response.status); } catch (_) {}
    }
    if (response.status === 204) return null;
    var text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  var api = {
    base: _API_BASE,
    // url(path) — resolve a same-site page path relative to the app root,
    // safe on both localhost and the deployed site.
    // Usage: window.api.url('pages/home.html')
    url:    function (path)        { return _appRoot + path; },
    /** @template T @param {string} path @returns {Promise<T>} */
    get:    function (path)        { return _apiRequest('GET',    path); },
    /** @template T @param {string} path @param {*} [body] @returns {Promise<T>} */
    post:   function (path, body)  { return _apiRequest('POST',   path, body); },
    /** @template T @param {string} path @param {*} [body] @returns {Promise<T>} */
    patch:  function (path, body)  { return _apiRequest('PATCH',  path, body); },
    /** @template T @param {string} path @returns {Promise<T>} */
    delete: function (path)        { return _apiRequest('DELETE', path); },
    /** @template T @param {string} path @param {FormData} fd @returns {Promise<T>} */
    upload: function (path, fd)    { return _apiRequest('POST',   path, fd, true); },
    /** @template T @param {string} path @param {FormData} fd @param {*} [opts] @param {Record<string,string>} [hdrs] @returns {Promise<T>} */
    uploadWith: function (path, fd, opts, hdrs) { return _apiRequest('POST', path, fd, true, hdrs, opts); },
    // reading-access-tracking — GET/POST/PATCH with extra request headers
    // (X-Reading-Password / X-Reading-Anon) + optional opts ({noRedirect:true}
    // suppresses the 401→login bounce for the anonymous share-link path).
    /** @template T @param {string} path @param {Record<string,string>} [hdrs] @param {*} [opts] @returns {Promise<T>} */
    getWith:   function (path, hdrs, opts)       { return _apiRequest('GET',   path, null, false, hdrs, opts); },
    /** @template T @param {string} path @param {*} [body] @param {Record<string,string>} [hdrs] @param {*} [opts] @returns {Promise<T>} */
    postWith:  function (path, body, hdrs, opts) { return _apiRequest('POST',  path, body, false, hdrs, opts); },
    /** @template T @param {string} path @param {*} [body] @param {Record<string,string>} [hdrs] @param {*} [opts] @returns {Promise<T>} */
    patchWith: function (path, body, hdrs, opts) { return _apiRequest('PATCH', path, body, false, hdrs, opts); },
    // LIBRARY-0061 T016: DELETE with a JSON body (a Library mark's item_key,
    // which can hold a "/"), plus opts ({noRedirect:true} on public pages).
    /** @template T @param {string} path @param {*} [body] @param {Record<string,string>} [hdrs] @param {*} [opts] @returns {Promise<T>} */
    deleteWith: function (path, body, hdrs, opts) { return _apiRequest('DELETE', path, body, false, hdrs, opts); },
    // U-07: sign-out drops the keepalive token so no later request reuses it.
    clearAuthCache: function () { _lastToken = null; _lastTokenOwner = null; },
  };

  // Expose only what the page scripts need
  window.initSupabase = initSupabase;
  window.getSupabase  = getSupabase;
  window.api          = api;
})();
