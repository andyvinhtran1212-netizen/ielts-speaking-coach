// RESULTSHEET-0065 FR-050 / plan 5.4: the three exits of a result sheet and the
// order that picks "Bài tiếp". A source that failed or is absent is skipped.
import { assignmentAction } from './my-class-model.mjs';

const SKILL_HUBS = Object.freeze({
  speaking: '/speaking', writing: '/writing/dashboard', listening: '/listening', reading: '/reading?hub=1',
});
const SAFE_PATH = /^\/(?!\/)[^\s]*$/;
const DEFAULT_ASSIGNMENT_HREF = '/course/class';

function safeHref(value) {
  return typeof value === 'string' && SAFE_PATH.test(value) ? value : null;
}

function dueTime(row) {
  const t = row?.assignment?.dueAt ? Date.parse(row.assignment.dueAt) : NaN;
  return Number.isFinite(t) ? t : Infinity;
}

/** Next unsubmitted, still-startable assignment: same skill first, then due date. */
function pickAssignment(rows, skill) {
  if (!Array.isArray(rows)) return null;
  const open = rows.filter((row) => row && !row.submittedAt && assignmentAction(row)?.kind === 'start');
  open.sort((a, b) => {
    const sameA = a.assignment?.skill === skill ? 0 : 1;
    const sameB = b.assignment?.skill === skill ? 0 : 1;
    return sameA - sameB || dueTime(a) - dueTime(b);
  });
  return open[0] ?? null;
}

/**
 * ctx: `{skill, assignments?: normalized rows | null, assignmentHref?(row), nextLesson?: {href, title?} | null}`.
 * -> {kind:'assignment'|'lesson'|'hub', href, label} | null
 */
export function nextStep(ctx) {
  const skill = ctx?.skill;
  const row = pickAssignment(ctx?.assignments, skill);
  if (row) {
    const href = safeHref(typeof ctx.assignmentHref === 'function' ? ctx.assignmentHref(row) : DEFAULT_ASSIGNMENT_HREF);
    if (href) return { kind: 'assignment', href, label: row.assignment.title };
  }
  const lessonHref = safeHref(ctx?.nextLesson?.href);
  if (lessonHref) {
    return { kind: 'lesson', href: lessonHref, label: ctx.nextLesson.title || 'Bài tiếp trong lộ trình' };
  }
  const hub = SKILL_HUBS[skill];
  return hub ? { kind: 'hub', href: hub, label: 'Trang kỹ năng' } : null;
}

/**
 * The exits, in order: review, retry, next. An exit without a target is left out.
 * ctx adds `hasAnnotations`, `retryHref`.
 */
export function resultExits(ctx) {
  const exits = [];
  if (ctx?.hasAnnotations === true) exits.push({ key: 'review', label: 'Xem lại', href: '#annotations' });
  const retryHref = safeHref(ctx?.retryHref);
  if (retryHref) exits.push({ key: 'retry', label: 'Làm lại', href: retryHref });
  const next = nextStep(ctx);
  if (next) exits.push({ key: 'next', label: 'Bài tiếp', href: next.href, detail: next.label, source: next.kind });
  return exits;
}
