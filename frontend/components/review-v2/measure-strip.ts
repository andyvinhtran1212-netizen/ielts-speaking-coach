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
