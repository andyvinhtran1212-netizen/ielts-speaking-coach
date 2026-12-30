// @ts-check
// CLASS-START-CLOSES-PRACTICE-1 (D-1245): the learner's other open attempt at the test,
// as the server names it, and what the page does with it when Start is pressed. The
// field is optional: without it the page starts at once and the server decides. Each start
// sends what the learner agreed to close (`agreedToClose`); the server refuses with the
// same field when it would close more than that, and the page asks again.
import { OTHER_ATTEMPT_STRINGS as S } from './exam-room/strings-other-attempt.mjs';

/** @typedef {{ source: 'self' | 'class' | 'mock', answered: number | null, closable: boolean, class_item: string | null, closes?: ClosedAttempt[] }} OtherOpenAttempt */
/** @typedef {{ attempt_id: string, answered: number }} ClosedAttempt an attempt that the start closes */
/** @typedef {{ href: string, label: string }} Link */
/**
 * `ask`: the start closes it, so the learner decides first; `warning` is for a question
 * that is asked anyway. `blocked`: the server would refuse; `link` is the way on.
 * @typedef {{ kind: 'ask', title: string, body: string, confirm: string, cancel: string, warning: string }
 *   | { kind: 'blocked', message: string, link: Link }} StartPlan
 */

/** @param {any} list @returns {ClosedAttempt[]} */
const closedAttempts = (list) => (Array.isArray(list) ? list : [])
  .filter((item) => typeof item?.attempt_id === 'string' && item.attempt_id && Number.isInteger(item.answered) && item.answered >= 0)
  .map((item) => ({ attempt_id: item.attempt_id, answered: item.answered }));

/** The field of a boot or in-progress reply; `null` when absent or not understood. @param {any} payload @returns {OtherOpenAttempt | null} */
export function otherOpenAttempt(payload) {
  const field = payload?.other_open_attempt;
  if (!field || !['self', 'class', 'mock'].includes(field.source)) return null;
  const answered = Number.isInteger(field.answered) && field.answered >= 0 ? field.answered : null;
  return {
    source: field.source, answered, closable: field.closable === true && field.source !== 'mock',
    class_item: typeof field.class_item === 'string' && field.class_item ? field.class_item : null,
    closes: closedAttempts(field.closes),
  };
}

/**
 * A 409 `other_attempt_open` of the start: the attempts it would close, without the one this
 * page offers to continue, which the page has just read again.
 * @param {any} caught @param {string | null | undefined} resumedId
 * @returns {{ other: OtherOpenAttempt | null } | null} `null`: another error
 */
export function refusedStart(caught, resumedId) {
  if (caught?.status !== 409 || caught?.detail?.reason !== 'other_attempt_open') return null;
  const other = otherOpenAttempt(caught.detail);
  const closes = (other?.closes || []).filter((item) => item.attempt_id !== resumedId);
  if (!other || !closes.length) return { other: null };
  const most = Math.max(...closes.map((item) => item.answered));
  // The server names the one with the most work, which may be the attempt left out here.
  const top = closes.find((item) => item.answered === most);
  const named = caught.detail.other_open_attempt.closes.find((/** @type {any} */ item) => item?.attempt_id === top?.attempt_id);
  const source = named?.source === 'class' || named?.source === 'self' ? named.source : other.source;
  return { other: { ...other, source, closes, answered: most } };
}

/**
 * What the learner saw and agreed to close when they pressed Start. An attempt that the page
 * could not name is not in the list, so the server refuses instead of closing it.
 * @param {OtherOpenAttempt | null} other
 * @param {{ attempt_id: string, answered: number } | null} resumed the attempt this page offers to continue
 * @returns {ClosedAttempt[]}
 */
export function agreedToClose(other, resumed) {
  const list = (other?.closable && other.closes) || [];
  return resumed ? [{ attempt_id: resumed.attempt_id, answered: resumed.answered }, ...list.filter((item) => item.attempt_id !== resumed.attempt_id)] : list;
}

/** Rows of a server reply with text in them, counted the way the server counts. @param {any} rows @returns {number} */
export const answeredRows = (rows) => (Array.isArray(rows) ? rows : [])
  .filter((row) => String(row?.user_answer ?? '').trim()).length;

/**
 * @param {OtherOpenAttempt | null} other
 * @param {{ classItem: string | null | undefined, attemptHref?: (classItem: string | null) => string, changed?: boolean }} page `changed`: the server has just refused a start
 * @returns {StartPlan | null} `null`: start at once
 */
export function startPlan(other, { classItem, attemptHref, changed }) {
  if (!other || (other.closable && other.answered === 0)) return null;
  if (other.source === 'mock') return { kind: 'blocked', message: S.mockOpen, link: { href: '/tests', label: S.openMock } };
  const forClass = Boolean(classItem);
  const worked = (other.closes || []).filter((item) => item.answered > 0);
  const total = worked.reduce((sum, item) => sum + item.answered, 0);
  const many = other.closable && worked.length > 1;
  const unfinished = many ? S.unfinishedMany(worked.length, total) : S.unfinished(other.source, other.answered, forClass);
  if (!other.closable) {
    return {
      kind: 'blocked', message: `${unfinished} ${S.finishFirst(other.source, forClass)}`,
      link: { href: attemptHref ? attemptHref(other.class_item) : '/home', label: S.openAttempt },
    };
  }
  return {
    kind: 'ask', title: S.title(forClass), body: `${changed ? `${S.changed} ` : ''}${unfinished} ${S.willClose(forClass, many)}`,
    confirm: S.confirm(forClass), cancel: S.cancel, warning: many ? S.alsoClosesMany(worked.length, total) : S.alsoCloses(other.source, other.answered, forClass),
  };
}

/**
 * What the page's own "start over" question adds.
 * @param {{ source?: string } | null} resumed the attempt this page offers to continue
 * @param {string | null | undefined} classItem
 * @param {StartPlan | null} plan
 * @param {boolean} [changed] the server has just refused a start
 */
export function startOverWarning(resumed, classItem, plan, changed) {
  return [
    changed ? S.changed : '',
    resumed?.source === 'class' && !classItem ? S.classWorkNote : '',
    plan?.kind === 'ask' ? plan.warning : '',
  ].filter(Boolean).join(' ');
}
