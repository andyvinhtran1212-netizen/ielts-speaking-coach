// @ts-check
// CLASS-START-CLOSES-PRACTICE-1 (D-1245): the learner's other open attempt at the test,
// as the server names it, and what the page does with it when Start is pressed. The
// field is optional: without it the page starts at once and the server decides.
import { OTHER_ATTEMPT_STRINGS as S } from './exam-room/strings-other-attempt.mjs';

/** @typedef {{ source: 'self' | 'class' | 'mock', answered: number | null, closable: boolean, class_item: string | null }} OtherOpenAttempt */
/** @typedef {{ href: string, label: string }} Link */
/**
 * `ask`: the start closes it, so the learner decides first; `warning` is for a question
 * that is asked anyway. `blocked`: the server would refuse; `link` is the way on.
 * @typedef {{ kind: 'ask', title: string, body: string, confirm: string, cancel: string, warning: string }
 *   | { kind: 'blocked', message: string, link: Link }} StartPlan
 */

/** The field of a boot or in-progress reply; `null` when absent or not understood. @param {any} payload @returns {OtherOpenAttempt | null} */
export function otherOpenAttempt(payload) {
  const field = payload?.other_open_attempt;
  if (!field || !['self', 'class', 'mock'].includes(field.source)) return null;
  const answered = Number.isInteger(field.answered) && field.answered >= 0 ? field.answered : null;
  return {
    source: field.source, answered, closable: field.closable === true && field.source !== 'mock',
    class_item: typeof field.class_item === 'string' && field.class_item ? field.class_item : null,
  };
}

/**
 * @param {OtherOpenAttempt | null} other
 * @param {{ classItem: string | null | undefined, attemptHref?: (classItem: string | null) => string }} page
 * @returns {StartPlan | null} `null`: start at once
 */
export function startPlan(other, { classItem, attemptHref }) {
  if (!other || (other.closable && other.answered === 0)) return null;
  if (other.source === 'mock') return { kind: 'blocked', message: S.mockOpen, link: { href: '/tests', label: S.openMock } };
  const forClass = Boolean(classItem);
  const unfinished = S.unfinished(other.source, other.answered, forClass);
  if (!other.closable) {
    return {
      kind: 'blocked', message: `${unfinished} ${S.finishFirst(other.source, forClass)}`,
      link: { href: attemptHref ? attemptHref(other.class_item) : '/home', label: S.openAttempt },
    };
  }
  return {
    kind: 'ask', title: S.title(forClass), body: `${unfinished} ${S.willClose(forClass)}`,
    confirm: S.confirm(forClass), cancel: S.cancel, warning: S.alsoCloses(other.source, other.answered, forClass),
  };
}

/**
 * What the page's own "start over" question adds.
 * @param {{ source?: string } | null} resumed the attempt this page offers to continue
 * @param {string | null | undefined} classItem
 * @param {StartPlan | null} plan
 */
export function startOverWarning(resumed, classItem, plan) {
  return [
    resumed?.source === 'class' && !classItem ? S.classWorkNote : '',
    plan?.kind === 'ask' ? plan.warning : '',
  ].filter(Boolean).join(' ');
}
