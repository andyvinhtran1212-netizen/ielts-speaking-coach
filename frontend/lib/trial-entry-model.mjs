// PUBLICSITE-0059 FR-021 (G05-T21) — what the public home page shows for the
// free-trial entry. Pure: the caller reads `GET /api/trial/public-config`
// (TRIALCAP-0080 plan 5.2.3) and, only for a signed-in visitor,
// `GET /api/trial/status`; this file turns both into one of four views.
//
//   'open'            (a) the entry shows, with the daily-limit line
//   'site_exhausted'  (b) the entry stays, with "Hôm nay đã hết lượt chấm thử"
//   'paused'          (c)/(d) paused, unreadable or `unavailable`: the Library entry
//   'hidden'          (e) the viewer once had an online course: no entry, no reason
//
// Server HTML is always the 'paused' look; the client upgrades it, so a visitor
// never sees a wrong button flash while the config is still loading.

export const TRIAL_HREF = '/trial/writing';

/** @typedef {'open' | 'site_exhausted' | 'paused' | 'hidden'} TrialEntryView */

function skillOf(config, key) {
  const skill = config && typeof config === 'object' ? config[key] : null;
  return skill && typeof skill === 'object' ? skill : null;
}

/**
 * @param {unknown} publicConfig the public-config body, or null/undefined when it could not be read
 * @param {{ status?: number, code?: string, detail?: unknown, eligible?: boolean } | null | undefined} viewerStatus
 *   null for a visitor without a session (never call /api/trial/status for them);
 *   otherwise what the status read gave: a 200 body's `eligible` (false for an
 *   account that may not try — the backend answers 200 `eligible:false` when the
 *   programme is closed too), or the error's status with `code` / string `detail`
 *   (api.js keeps `{detail: "trial_not_eligible"}` as a string `detail`)
 * @returns {TrialEntryView}
 */
export function trialEntryView(publicConfig, viewerStatus) {
  if (viewerStatus) {
    if (viewerStatus.eligible === false) return 'hidden';
    if (viewerStatus.status === 403 && (viewerStatus.code === 'trial_not_eligible' || viewerStatus.detail === 'trial_not_eligible')) return 'hidden';
    // Signed-in status read is indeterminate (401, non-eligibility 403, 429, 5xx, network, malformed)
    // or lacks an explicit boolean `eligible === true`: fail closed to the Library fallback
    // rather than falling through to publicConfig ('open').
    if (viewerStatus.status !== 200 || viewerStatus.eligible !== true) return 'paused';
  }
  const skills = [skillOf(publicConfig, 'writing'), skillOf(publicConfig, 'speaking')];
  if (skills.some((s) => s && s.open === true)) return 'open';
  if (skills.every((s) => s && s.reason === 'site_daily_exhausted')) return 'site_exhausted';
  return 'paused';
}

/** True when the phone menu gets its "Chấm thử" row and the hero its trial button. */
export function trialEntryShown(view) {
  return view === 'open' || view === 'site_exhausted';
}

/** The phone-menu row for PublicTopNav's `mobileExtraItem`; undefined when the entry is off. */
export function trialMenuItem(view) {
  return trialEntryShown(view) ? { label: 'Chấm thử', href: TRIAL_HREF } : undefined;
}

function count(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * The "số bài mỗi ngày có giới hạn" line, numbers taken from the API only.
 * Returns null when no number is readable, so the caller hides the sentence.
 * @returns {string | null}
 */
export function trialDailyLimitText(publicConfig) {
  const writing = skillOf(publicConfig, 'writing');
  const speaking = skillOf(publicConfig, 'speaking');
  const parts = [];
  if (writing && writing.open === true) {
    const daily = writing.per_user_daily || {};
    if (count(daily.task1) !== null) parts.push(`Writing Task 1 ${daily.task1} bài`);
    if (count(daily.task2) !== null) parts.push(`Writing Task 2 ${daily.task2} bài`);
  }
  if (speaking && speaking.open === true) {
    const daily = speaking.per_user_daily || {};
    if (count(daily.part2) !== null) parts.push(`Speaking ${daily.part2} bài Part 2`);
  }
  if (!parts.length) return null;
  return `Mỗi ngày một tài khoản chấm thử tối đa: ${parts.join(', ')}.`;
}

export const TRIAL_EXHAUSTED_LINE = 'Hôm nay đã hết lượt chấm thử · mở lại 00:00';

/**
 * Reads the public config and, only when `signedIn`, the viewer's trial status
 * through the browser transport (`window.api.getWith`), then returns
 * `{ view, config }`. Never throws: any failure is the 'paused' look.
 * @param {{ getWith: Function }} api
 * @param {boolean} signedIn
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ view: TrialEntryView, config: any }>}
 */
export async function loadTrialEntry(api, signedIn, options = {}) {
  const signal = options && options.signal ? options.signal : undefined;
  const configOpts = signal ? { noRedirect: true, signal } : { noRedirect: true };
  let config = null;
  try {
    config = await api.getWith('/api/trial/public-config', undefined, configOpts);
  } catch {
    config = null;
  }
  if (signal?.aborted) return { view: 'paused', config: null };
  let viewer = null;
  if (signedIn) {
    const statusOpts = signal
      ? { noRedirect: true, announceDisplaced: true, signal }
      : { noRedirect: true, announceDisplaced: true };
    try {
      const body = await api.getWith('/api/trial/status', undefined, statusOpts);
      viewer = body && typeof body === 'object' && typeof body.eligible === 'boolean'
        ? { status: 200, eligible: body.eligible }
        : { status: 0 };
    } catch (error) {
      const e = error && typeof error === 'object' ? error : {};
      viewer = { status: e.status ?? 0, code: e.code, detail: e.detail };
    }
  }
  if (signal?.aborted) return { view: 'paused', config: null };
  return { view: trialEntryView(config, viewer), config };
}

/**
 * Calls `run(api)` once the browser transport exists: now if `win.api` is
 * there, otherwise when the runtime boundary announces it (api.js loads after
 * the page's first effects). Returns an unsubscribe function.
 * @param {{ api?: { getWith?: Function }, addEventListener: Function, removeEventListener: Function }} win
 */
export function whenApiReady(win, run) {
  const ready = () => (win.api && typeof win.api.getWith === 'function' ? win.api : null);
  const now = ready();
  if (now) { run(now); return () => {}; }
  const onReady = () => {
    const api = ready();
    if (!api) return;
    win.removeEventListener('aver:supabase-runtime-ready', onReady);
    run(api);
  };
  win.addEventListener('aver:supabase-runtime-ready', onReady);
  return () => win.removeEventListener('aver:supabase-runtime-ready', onReady);
}
