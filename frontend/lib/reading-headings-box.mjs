// @ts-check
// Mục 1036 · D-1338: the "List of Headings" box sticks to the top of the question
// column, so a question scrolled to by number or by Tab must stop below it. When
// too little of the column is left, the box scrolls away with the page instead.

/** Below this much free column the box stops sticking. */
export const UNSTICK_BELOW_PX = 180;
/** It sticks again only from here, so a bar that grows and shrinks cannot make it flicker. */
export const STICK_FROM_PX = 230;
const GAP_PX = 12;

/**
 * @param {{ box: number, column: number, paddingTop?: number, sticky?: boolean }} input
 *   heights in px; `sticky` is what the box does now.
 * @returns {{ sticky: boolean, clearance: number } | null} null when nothing can be
 *   measured (the column is on a hidden tab): keep what was there.
 */
export function headingsBoxLayout({ box, column, paddingTop = 0, sticky = true }) {
  if (!(box > 0) || !(column > 0)) return null;
  const left = column - paddingTop - box;
  const stays = left >= (sticky ? UNSTICK_BELOW_PX : STICK_FROM_PX);
  return { sticky: stays, clearance: stays ? Math.ceil(box + paddingTop + GAP_PX) : 0 };
}

/** @param {Element} node @returns {HTMLElement} the element that scrolls it */
export function scrollColumnOf(node) {
  for (let at = node.parentElement; at; at = at.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  }
  return document.documentElement;
}

/**
 * Measures the box of one question group and writes the result on the group,
 * where reading-exam-next.css reads it. A group without the box is left alone.
 * @param {Element | null | undefined} group
 */
export function measureHeadingsBox(group) {
  if (!(group instanceof HTMLElement)) return;
  const box = group.querySelector('.exam-headings-box');
  if (!(box instanceof HTMLElement)) return;
  const column = scrollColumnOf(group);
  const layout = headingsBoxLayout({
    box: box.offsetHeight,
    column: column.clientHeight,
    paddingTop: parseFloat(getComputedStyle(column).paddingTop) || 0,
    sticky: group.dataset.headingsBox !== 'static',
  });
  if (!layout) return;
  group.dataset.headingsBox = layout.sticky ? 'sticky' : 'static';
  group.style.setProperty('--reading-headings-clearance', `${layout.clearance}px`);
}

/**
 * Keeps the measure right while the box or the column changes size.
 * @param {Element | null | undefined} group
 * @returns {(() => void) | undefined}
 */
export function watchHeadingsBox(group) {
  const box = group?.querySelector('.exam-headings-box');
  if (!group || !box) return undefined;
  measureHeadingsBox(group);
  if (typeof ResizeObserver === 'undefined') return undefined;
  const observer = new ResizeObserver(() => measureHeadingsBox(group));
  observer.observe(box);
  observer.observe(scrollColumnOf(group));
  return () => observer.disconnect();
}

/**
 * Tab brings the select into view, but the question number can sit on a row above
 * it, still behind the box: bring the whole card. A press with the mouse is left
 * alone, so the page never moves under an opening list.
 * @param {{ target: EventTarget | null }} event
 */
export function showFocusedCard({ target }) {
  if (!(target instanceof Element) || !target.matches(':focus-visible')) return;
  target.closest('.exam-q')?.scrollIntoView?.({ block: 'nearest' });
}
