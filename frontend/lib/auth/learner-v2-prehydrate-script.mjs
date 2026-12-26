// HOME-V2-PREHYDRATE-HINT-1 (D-357): on a hard load of /home the server sends
// the legacy tree, because the learner_v2 hint lives only in localStorage.
// This snippet runs inside AuthedShell's existing anti-flash <script> (no third
// inline script; same nonce), before first paint, and marks
// <html data-lv2-hint="on"> so home.css hides the legacy tree and draws a
// "Đang mở Hôm nay" frame until React decides.
//
// It sets the mark only when ALL hold:
//   * the page is exactly /home and the URL has no `classic` parameter;
//   * localStorage holds exactly ONE account id across `sb-*-auth-token` keys
//     (same reading as readPersistedSupabaseAccountId in learner-v2-hint.mjs;
//     two sessions or none → nothing);
//   * that account's hint `aver:learner_v2_hint:<id>` is '1'.
// Unlike readEffectiveLearnerV2Hint it never falls back to "the only hint
// left" without a session, so a signed-out browser never sees the frame.
// Any error leaves the page untouched. A timer drops the mark after
// LV2_PREHYDRATE_MAX_MS even if React never hydrates, so the page can never
// stay blank; HomeTreeSwitch drops it sooner (clearLearnerV2PrehydrateHint).
//
// Plain ES5 on purpose: it runs before any bundle, in every browser we serve.

export const LV2_PREHYDRATE_ATTR = 'data-lv2-hint';
export const LV2_PREHYDRATE_MAX_MS = 6000;

export const LV2_PREHYDRATE_SCRIPT = `
(function () {
  try {
    if (location.pathname !== '/home') return;
    if (/[?&]classic(=|&|$)/.test(location.search)) return;
    var store = window.localStorage;
    var ids = [];
    for (var i = 0; i < store.length; i++) {
      var key = store.key(i);
      if (!key || !/^sb-.+-auth-token$/.test(key)) continue;
      var raw = store.getItem(key);
      if (!raw) continue;
      var parsed;
      try { parsed = JSON.parse(raw); } catch (e) { continue; }
      var id = parsed && parsed.user && parsed.user.id != null
        ? parsed.user.id
        : parsed && parsed.currentSession && parsed.currentSession.user && parsed.currentSession.user.id;
      if (typeof id === 'string' && id && ids.indexOf(id) < 0) ids.push(id);
    }
    if (ids.length !== 1) return;
    if (store.getItem('aver:learner_v2_hint:' + ids[0]) !== '1') return;
    var root = document.documentElement;
    root.setAttribute('${LV2_PREHYDRATE_ATTR}', 'on');
    setTimeout(function () { root.removeAttribute('${LV2_PREHYDRATE_ATTR}'); }, ${LV2_PREHYDRATE_MAX_MS});
  } catch (e) {}
})();
`.trim();

/** Drops the pre-hydration mark; safe to call on any page, any number of times. */
export function clearLearnerV2PrehydrateHint(doc = typeof document === 'undefined' ? null : document) {
  try {
    doc?.documentElement?.removeAttribute(LV2_PREHYDRATE_ATTR);
  } catch {
    // Nothing to undo.
  }
}
