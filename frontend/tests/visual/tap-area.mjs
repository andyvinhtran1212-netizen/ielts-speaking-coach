// What a finger can hit: the box around every point where the browser gives the
// tap to `el` (its own box, a ::after that widens it, minus whatever lies on top).
// Runs in the page, so it is passed to `locator.evaluate` and keeps no outer reference.
export function tapArea(el) {
  el.scrollIntoView({ block: 'center' });
  const own = el.getBoundingClientRect();
  const x = own.left + own.width / 2;
  const y = own.top + own.height / 2;
  const hits = (px, py) => {
    const found = document.elementFromPoint(px, py);
    return Boolean(found) && (found === el || el.contains(found));
  };
  const reach = (dx, dy) => {
    let n = 0;
    while (n < 2000 && hits(x + dx * (n + 0.5), y + dy * (n + 0.5))) n += 0.5;
    return n;
  };
  const [left, right, up, down] = [reach(-1, 0), reach(1, 0), reach(0, -1), reach(0, 1)];
  return {
    width: left + right, height: up + down,
    // A neighbour that reaches over this control takes part of its own box away.
    whole: left + right >= own.width - 1 && up + down >= own.height - 1,
  };
}
