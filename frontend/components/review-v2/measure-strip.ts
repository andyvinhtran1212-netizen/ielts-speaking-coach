/** Publish the bottom strip's height as `--rv2-strip-h` on <html>.
 *
 * The question strip (and the Listening player above it) sticks to the bottom
 * of the window and wraps to more rows on some widths. review-v2.css sizes the
 * source column and the page's scroll padding with the measured height, so
 * nothing comes to rest behind it. Used as a ref callback; the value goes with
 * the strip. */
export function measureStrip(strip: HTMLElement | null): (() => void) | undefined {
  if (!strip) return undefined;
  const root = document.documentElement;
  const measure = () => {
    root.style.setProperty('--rv2-strip-h', `${Math.ceil(strip.getBoundingClientRect().height)}px`);
  };
  measure();
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  observer?.observe(strip);
  return () => {
    observer?.disconnect();
    root.style.removeProperty('--rv2-strip-h');
  };
}

/** Bring the question number the keyboard just reached fully into the sideways-scrolling row.
 *
 * Browsers leave a control that is already partly visible where it is, so Tab
 * could stop on a number half cut by the edge of the row. Only the row moves,
 * never the page, and a mouse press is left alone. */
export function revealInRow(event: { currentTarget: HTMLElement; target: EventTarget }): void {
  const row = event.currentTarget;
  const button = event.target as HTMLElement;
  if (!button.matches(':focus-visible')) return;
  const edge = row.getBoundingClientRect();
  const box = button.getBoundingClientRect();
  if (box.left < edge.left) row.scrollLeft -= edge.left - box.left;
  else if (box.right > edge.right) row.scrollLeft += box.right - edge.right;
}
