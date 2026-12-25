// Mục 1036 · D-1338: a question reached by number or by Tab stops below the headings box.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { headingsBoxLayout, measureHeadingsBox, showFocusedCard, watchHeadingsBox } from '@/lib/reading-headings-box.mjs';

afterEach(() => { document.body.innerHTML = ''; vi.unstubAllGlobals(); });

/** A question column with a group in it; heights are set by hand, jsdom has no layout. */
function column({ box, height, paddingTop = 0, bank = 'exam-headings-box' }: { box: number; height: number; paddingTop?: number; bank?: string }) {
  document.body.innerHTML = `<div id="col" style="overflow-y:auto;padding-top:${paddingTop}px"><section class="exam-questions__group"><aside class="${bank}"></aside><article class="exam-q"></article></section></div>`;
  const size = { box, height };
  const col = document.getElementById('col')!;
  const group = document.querySelector('section') as HTMLElement;
  Object.defineProperty(col, 'clientHeight', { get: () => size.height });
  Object.defineProperty(document.querySelector('aside')!, 'offsetHeight', { get: () => size.box });
  const now = () => [group.dataset.headingsBox, group.style.getPropertyValue('--reading-headings-clearance')];
  return { size, group, now };
}

describe('headingsBoxLayout', () => {
  it('adds the column padding to the room it keeps, and to what the box takes', () => {
    expect(headingsBoxLayout({ box: 299, column: 591 })).toEqual({ sticky: true, clearance: 311 });
    expect(headingsBoxLayout({ box: 295, column: 496, paddingTop: 20 })).toEqual({ sticky: true, clearance: 327 });
    expect(headingsBoxLayout({ box: 295, column: 448, paddingTop: 20 })).toEqual({ sticky: false, clearance: 0 });
  });

  it('lets go below 180 px and sticks again only from 230 px', () => {
    expect(headingsBoxLayout({ box: 300, column: 480 })!.sticky).toBe(true);
    expect(headingsBoxLayout({ box: 300, column: 479 })!.sticky).toBe(false);
    expect(headingsBoxLayout({ box: 300, column: 529, sticky: false })!.sticky).toBe(false);
    expect(headingsBoxLayout({ box: 300, column: 530, sticky: false })!.sticky).toBe(true);
  });
});

describe('measureHeadingsBox', () => {
  it('writes the clearance on the group, and keeps it while the column is hidden', () => {
    const { size, group, now } = column({ box: 299, height: 591 });
    measureHeadingsBox(group);
    expect(now()).toEqual(['sticky', '311px']);
    size.box = 0; size.height = 0;
    measureHeadingsBox(group);
    expect(now()).toEqual(['sticky', '311px']);
  });

  it('a bottom bar that grows by 44 px and shrinks back does not switch a released box on and off', () => {
    const { size, group, now } = column({ box: 300, height: 470 });
    measureHeadingsBox(group);
    expect(now()).toEqual(['static', '0px']);
    size.height = 514;
    measureHeadingsBox(group);
    expect(now()).toEqual(['static', '0px']);
  });

  it('leaves the groups of other banks alone', () => {
    const { group, now } = column({ box: 299, height: 591, bank: 'exam-word-bank-box' });
    measureHeadingsBox(group);
    expect(watchHeadingsBox(group)).toBeUndefined();
    measureHeadingsBox(null);
    expect(now()).toEqual([undefined, '']);
  });

  it('watches the box and the column, and stops when the group goes away', () => {
    let fire = () => {};
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class { constructor(done: () => void) { fire = done; } observe = observe; disconnect = disconnect; });
    const { size, group, now } = column({ box: 299, height: 591 });
    const stop = watchHeadingsBox(group)!;
    expect(observe.mock.calls.map(([node]) => node)).toEqual([document.querySelector('aside'), document.getElementById('col')]);
    size.box = 532;
    fire();
    expect(now()).toEqual(['static', '0px']);
    stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

it('Tab brings the whole card into view; a press with the mouse moves nothing', () => {
  document.body.innerHTML = '<article class="exam-q"><select></select></article>';
  const card = document.querySelector('article')!;
  const select = document.querySelector('select')!;
  card.scrollIntoView = vi.fn();
  const byKeyboard = vi.spyOn(select, 'matches').mockReturnValue(false);
  showFocusedCard({ target: select });
  expect(card.scrollIntoView).not.toHaveBeenCalled();
  byKeyboard.mockReturnValue(true);
  showFocusedCard({ target: select });
  expect(card.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
});
