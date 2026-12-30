// "Lần đầu vào" at /start (LEARNERCORE-0063 FR-065; sheet TroGiupLanDau
// screen 2). Pure decisions, so the page and its tests share one truth.
import { learnerV2Enabled } from './auth-wire-model.mjs';
import { sanitizeLearnerNext } from './safe-next.mjs';

/** Band choices of step 2 and of the goal at /progress; '' is no goal (nothing is saved). */
export const START_BANDS = Object.freeze(['4.0', '4.5', '5.0', '5.5', '6.0', '6.5', '7.0', '7.5', '8.0', '8.5']);

/**
 * Where /start sends the visitor before drawing anything.
 * - a valid `next` (ENROLL-0060 FR-031) wins: the visitor came for that page;
 * - a finished onboarding never shows again → `/home`;
 * - `learner_v2` off for this account → the legacy `/onboarding` (the v2 tree
 *   is behind the flag, LEARNERCORE-0063 FR-090; login does the same);
 * - otherwise the steps are shown (`null`).
 * @param {{ onboarding_completed?: unknown, learner_v2_enabled?: unknown } | null} me @param {unknown} next
 * @returns {string | null}
 */
export function startRedirect(me, next) {
  const target = sanitizeLearnerNext(typeof next === 'string' ? next : null);
  if (target) return target;
  if (me?.onboarding_completed === true) return '/home';
  if (!learnerV2Enabled(me)) return '/onboarding';
  return null;
}

/**
 * True when `GET /api/me/courses` (G04) holds an active online course.
 * Missing route, error or another shape → false (FR-065: nothing guessed).
 * @param {unknown} payload @returns {boolean}
 */
export function hasActiveOnlineCourse(payload) {
  const items = payload && typeof payload === 'object' ? /** @type {any} */ (payload).items : null;
  return Array.isArray(items) && items.some((item) => item?.kind === 'online' && item?.state === 'active');
}

/** True when `GET /api/class/me?summary=true` says the learner is in a class. */
export function hasClass(payload) {
  return Boolean(payload && typeof payload === 'object' && /** @type {any} */ (payload).has_class === true);
}

/**
 * The pre-chosen starting point of step 3 (FR-065). A class hides step 3: the
 * flow ends at the assigned work instead (`'class'`).
 * @param {{ online: boolean, inClass: boolean }} facts
 * @returns {'class' | 'online' | 'none'}
 */
export function startingPoint({ online, inClass }) {
  if (inClass) return 'class';
  return online ? 'online' : 'none';
}

/** Years a goal date may fall in: from this one to ten years after the current year in Vietnam. */
const FIRST_GOAL_YEAR = 2020;
const GOAL_YEARS_AHEAD = 10;

/**
 * True for a real calendar day in the form the server keeps (YYYY-MM-DD), in a year an
 * exam can be in. A date box takes "30/12/26" as the year 0026 and calls it valid
 * (item 1154). Ask only when saving: typing 2026 passes through 0002, 0020 and 0202.
 * @param {string} value @param {number} [nowMs]
 */
export function isGoalDate(value, nowMs = Date.now()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) return false;
  const year = Number(value.slice(0, 4));
  const thisYear = new Date(nowMs + 7 * 3_600_000).getUTCFullYear();
  return year >= FIRST_GOAL_YEAR && year <= thisYear + GOAL_YEARS_AHEAD;
}

/**
 * A saved goal date as the date boxes show it: one that could not be saved today shows as
 * empty, so saving the form clears it. Keep the raw value to compare with.
 * @param {string | null | undefined} saved @param {number} [nowMs]
 */
export function shownGoalDate(saved, nowMs = Date.now()) {
  return saved && isGoalDate(saved, nowMs) ? saved : '';
}

/**
 * The choices of "Band muốn đạt", at /start and /progress. A goal saved elsewhere (a teacher
 * can set any band up to 9) joins them, so it is shown and can be chosen again; it is never
 * sent back from here. `emptyLabel` null leaves the blank choice out: the server cannot
 * clear a band.
 * @param {string} savedBand @param {string | null} emptyLabel
 */
export function bandOptions(savedBand, emptyLabel) {
  const saved = Number(savedBand);
  const extra = saved > 0 && saved <= 9 && !START_BANDS.includes(savedBand) ? [savedBand] : [];
  const bands = [...START_BANDS, ...extra].sort((a, b) => Number(a) - Number(b));
  return [
    ...(emptyLabel === null ? [] : [{ value: '', label: emptyLabel }]),
    ...bands.map((b) => ({ value: b, label: b })),
  ];
}

/**
 * Body of the step-2 save: only the fields that differ from the goal already saved.
 * Emptying a saved date sends `exam_date: null`; a band outside the choices or a
 * malformed date is left out rather than sent.
 * @param {{ band: string, examDate: string }} goal
 * @param {{ band: string, examDate: string }} [saved]
 * @returns {{ target_band?: number, exam_date?: string | null }}
 */
export function goalPayload({ band, examDate }, saved = { band: '', examDate: '' }) {
  /** @type {{ target_band?: number, exam_date?: string | null }} */
  const body = {};
  if (band !== saved.band && START_BANDS.includes(band)) body.target_band = Number(band);
  if (examDate !== saved.examDate) {
    if (!examDate) body.exam_date = null;
    else if (isGoalDate(examDate)) body.exam_date = examDate;
  }
  return body;
}
