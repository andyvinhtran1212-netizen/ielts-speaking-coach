/** Bring a passage or transcript paragraph into view.
 *
 * In the new tree the source column is its own sticky scroller beside the
 * questions. `scrollIntoView` would scroll the page as well and carry the
 * question being read off the screen, so there only the column moves. Below
 * the two-column width (set in review-v2.css, per page) the column is static. */
export function scrollToSource(target: HTMLElement | null, { v2, behavior }: {
  v2: boolean;
  behavior: ScrollBehavior;
}): void {
  if (!target) return;
  const column = target.closest<HTMLElement>('.exam-passage');
  if (!v2 || !column || !isBeside(column)) {
    target.scrollIntoView({ behavior, block: 'center' });
    return;
  }
  const box = target.getBoundingClientRect();
  const frame = column.getBoundingClientRect();
  column.scrollTo({
    top: column.scrollTop + box.top - frame.top - (column.clientHeight - box.height) / 2,
    behavior,
  });
}

/** Another passage or section starts at its first line, not where the last one was left. */
export function sourceToTop(inside: HTMLElement | null): void {
  const column = inside?.closest<HTMLElement>('.exam-passage');
  if (column && isBeside(column)) column.scrollTop = 0;
}

function isBeside(column: HTMLElement): boolean {
  return getComputedStyle(column).position === 'sticky';
}
