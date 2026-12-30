import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installBackGuard, registerNavigationGuard } from '@/lib/navigation-guard';

// The journeys with Next's own router are in tests/reading-native/back-unsaved-guard.spec.js.
const next = vi.fn();
let release = () => {};

beforeAll(() => {
  installBackGuard();
  // Stands in for Next, whose listener is always added later.
  window.addEventListener('popstate', () => next(window.location.pathname));
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  window.history.pushState({ __NA: true }, '', '/list');
  window.history.pushState({ __NA: true }, '', '/edit');
  release = registerNavigationGuard((event) => { event.preventDefault(); });
});

afterEach(() => {
  // The guard keeps its state in the module: let a walk back in progress end.
  vi.runAllTimers();
  release();
  vi.useRealTimers();
  vi.restoreAllMocks();
  next.mockClear();
  document.body.replaceChildren();
});

/** Moves the browser as Back and Forward do; jsdom's own `history.go` waits on a timer. */
function travel(path: string, step: number) {
  History.prototype.replaceState.call(window.history, { __NA: true, __averStep: step }, '', path);
  window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
}
let stepOfList = 0;
const pressBack = () => travel('/list', stepOfList);
beforeEach(() => { stepOfList = window.history.state.__averStep - 1; });

describe('Back guard', () => {
  it('numbers only the entries Next wrote', () => {
    expect(window.history.state).toMatchObject({ __NA: true, __averStep: expect.any(Number) });
    window.history.replaceState({ other: 1 }, '');
    expect(window.history.state).toEqual({ other: 1 });
    window.history.replaceState(null, '');
    expect(window.history.state).toBeNull();
  });

  it('when the way back leads nowhere, Next gets the event so the page matches the address', () => {
    vi.spyOn(window, 'confirm').mockImplementation(() => { vi.advanceTimersByTime(300); return false; });
    const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
    pressBack();
    expect(go).toHaveBeenCalledWith(1);
    expect(next).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    expect(next.mock.calls).toEqual([['/list']]);
    expect(window.confirm).toHaveBeenCalledTimes(1);

    // The guard is not stuck: the next Back is seen again.
    window.history.pushState({ __NA: true }, '', '/edit');
    vi.advanceTimersByTime(5000);
    stepOfList = window.history.state.__averStep - 1;
    pressBack();
    expect(window.confirm).toHaveBeenCalledTimes(2);
  });

  it('a dialog that was never shown: the second Back leaves only within five seconds', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    vi.spyOn(window.history, 'go').mockImplementation(() => travel('/edit', stepOfList + 1));
    pressBack();
    expect(document.body.textContent).toBe('Còn phần chưa lưu. Bấm Back lần nữa để rời trang.');
    expect(window.location.pathname).toBe('/edit');
    expect(next).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5001);
    expect(document.body.textContent).toBe('');
    pressBack();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(next).not.toHaveBeenCalled();

    pressBack();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(next.mock.calls).toEqual([['/list']]);
  });

  it('a dialog that was never shown, then saved: work typed after the save asks again', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    vi.spyOn(window.history, 'go').mockImplementation(() => travel('/edit', stepOfList + 1));
    pressBack();
    release();
    release = registerNavigationGuard((event) => { event.preventDefault(); });
    pressBack();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(next).not.toHaveBeenCalled();
    // Still two presses to leave.
    pressBack();
    expect(next.mock.calls).toEqual([['/list']]);
  });

  it('after leaving is agreed to, a full page load does not ask again', () => {
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(unload()).toBe(true);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    pressBack();
    expect(next.mock.calls).toEqual([['/list']]);
    expect(unload()).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(unload()).toBe(true);
  });
});
