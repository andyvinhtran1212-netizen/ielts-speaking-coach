// RESULTSHEET-0065 FR-050 / plan 5.4: the three exits of a result sheet and the
// order that picks "Bài tiếp". A source that failed or is absent is skipped.
import { internalHref } from './internal-href.mjs';
import { assignmentAction } from './my-class-model.mjs';
import { SKILL_HUB_HREFS as SKILL_HUBS } from './skill-hub-model.mjs';


const safeHref = internalHref;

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
 * ctx: `{skill, assignments?: normalized rows | null, assignmentHref?(row) → path that opens the item, nextLesson?: {href, title?} | null}`.
 * -> {kind:'assignment'|'lesson'|'hub', href, label} | null
 */
export function nextStep(ctx) {
  const skill = ctx?.skill;
  // An assignment is offered only with a destination that opens that very item
  // (`assignmentHref`); without one this source is skipped, never a general page.
  const row = typeof ctx?.assignmentHref === 'function' ? pickAssignment(ctx?.assignments, skill) : null;
  if (row) {
    const href = safeHref(ctx.assignmentHref(row));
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
 * ctx adds `hasAnnotations`, `retryHref`, `retryLabel`, `returnHref`, `hideHub`.
 */
export function resultExits(ctx) {
  const exits = [];
  if (ctx?.hasAnnotations === true) exits.push({ key: 'review', label: 'Xem lại', href: '#annotations' });
  const retryHref = safeHref(ctx?.retryHref);
  const retryLabel = typeof ctx?.retryLabel === 'string' && ctx.retryLabel.trim() ? ctx.retryLabel.trim() : 'Làm lại';
  if (retryHref) exits.push({ key: 'retry', label: retryLabel, href: retryHref });
  const returnHref = safeHref(ctx?.returnHref);
  const next = nextStep(ctx);
  const duplicateHub = next?.kind === 'hub' && (ctx?.hideHub === true || (returnHref && next.href === returnHref));
  if (next && !duplicateHub) {
    const label = next.kind === 'hub' ? 'Luyện tiếp' : 'Bài tiếp';
    exits.push({ key: 'next', label, href: next.href, detail: next.label, source: next.kind });
  }
  return exits;
}
