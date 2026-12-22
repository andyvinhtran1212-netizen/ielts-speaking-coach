/** Bring a passage or transcript paragraph into view.
 *
 * In the new tree the source column is its own sticky scroller beside the
 * questions. `scrollIntoView` would scroll the page as well and carry the
 * question being read off the screen, so from 768px only the column moves. */
export function scrollToSource(target: HTMLElement | null, { v2, behavior }: {
  v2: boolean;
  behavior: ScrollBehavior;
}): void {
  if (!target) return;
  const column = target.closest<HTMLElement>('.exam-passage');
  const beside = v2 && column && window.matchMedia?.('(min-width: 768px)').matches;
  if (!beside) {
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
