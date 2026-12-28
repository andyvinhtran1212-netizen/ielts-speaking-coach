const NAVIGATION_GUARD_EVENT = 'aver:navigation-guard';

type NavigationGuard = (event: BeforeUnloadEvent) => void;

/**
 * Registers one guard for both native document exits and App Router intents.
 * The same callback therefore remains the canonical owner of dirty-state
 * policy regardless of which navigation mechanism initiated the transition.
 */
export function registerNavigationGuard(guard: NavigationGuard) {
  const appRouterGuard = (event: Event) => guard(event as BeforeUnloadEvent);
  window.addEventListener('beforeunload', guard);
  window.addEventListener(NAVIGATION_GUARD_EVENT, appRouterGuard);
  return () => {
    window.removeEventListener('beforeunload', guard);
    window.removeEventListener(NAVIGATION_GUARD_EVENT, appRouterGuard);
    leavingUntil = 0;
    // The notice was about work that is now saved: later work asks again.
    secondPressUntil = 0;
  };
}

export function navigationGuardBlocks() {
  return !window.dispatchEvent(new Event(NAVIGATION_GUARD_EVENT, { cancelable: true }));
}

/*
 * Back and Forward inside the app.
 *
 * After a soft navigation, Back only fires `popstate`: there is no
 * `beforeunload`, and Next swaps the page at once. The listener below asks
 * first when a guard reports unsaved work. "Stay" hides the event from Next and
 * walks back to the entry being edited; no history entry is ever added.
 */
const LEAVE_COPY = 'Phần đang sửa chưa lưu. Rời trang thì phần này sẽ mất.';
const NO_DIALOG_COPY = 'Còn phần chưa lưu. Bấm Back lần nữa để rời trang.';
const STEP_KEY = '__averStep';
const RETURN_TIMEOUT_MS = 500;
/** A person cannot dismiss a dialog this fast: the browser never showed it. */
const NO_DIALOG_MS = 100;
const SECOND_PRESS_MS = 5000;

/** The history entry whose page is on screen. */
let place = { url: '', step: 0 };
let returnTimer: number | undefined;
let returnDirection = 0;
let leavingUntil = 0;
let secondPressUntil = 0;

const pageOf = (href: string) => {
  const url = new URL(href, window.location.href);
  return url.origin + url.pathname + url.search;
};
const onPlacePage = () => pageOf(place.url) === pageOf(window.location.href);
const stepOf = (state: unknown) => {
  const step = (state as Record<string, unknown> | null)?.[STEP_KEY];
  return typeof step === 'number' ? step : undefined;
};

function rememberPlace() {
  place = { url: window.location.href, step: stepOf(window.history.state) ?? place.step };
}

function walkBack(distance: number) {
  returnDirection = Math.sign(distance);
  returnTimer = window.setTimeout(stopWalking, RETURN_TIMEOUT_MS);
  window.history.go(distance);
}

/** No `popstate` came: there is nowhere left to go in this direction. */
function stopWalking() {
  returnDirection = 0;
  if (onPlacePage()) return;
  // The address and the page must agree, so Next now gets the event it missed.
  allowLeaving();
  window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
}

function allowLeaving() {
  leavingUntil = performance.now() + SECOND_PRESS_MS;
  secondPressUntil = 0;
}

function showNoDialogNotice() {
  if (typeof window.showToast === 'function') {
    window.showToast(NO_DIALOG_COPY, 'warn', { timeout: SECOND_PRESS_MS });
    return;
  }
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  notice.style.cssText = 'position:fixed;left:16px;right:16px;bottom:24px;z-index:2147483647;max-width:420px;'
    + 'margin:0 auto;padding:12px 16px;border-radius:8px;background:#1f2937;color:#fff;font-size:16px;line-height:1.5;text-align:center';
  document.body.append(notice);
  // Filled after it is in the page, so screen readers announce it.
  notice.textContent = NO_DIALOG_COPY;
  window.setTimeout(() => notice.remove(), SECOND_PRESS_MS);
}

function onPopState(event: PopStateEvent) {
  if (returnDirection !== 0) {
    window.clearTimeout(returnTimer);
    event.stopImmediatePropagation();
    if (onPlacePage()) {
      returnDirection = 0;
      rememberPlace();
    } else walkBack(returnDirection);
    return;
  }
  // An entry without a number is one Next did not write, and does not act on.
  const distance = place.step - (stepOf(event.state) ?? place.step);
  if (onPlacePage() || distance === 0 || performance.now() < leavingUntil || !navigationGuardBlocks()) {
    rememberPlace();
    return;
  }
  const askedAt = performance.now();
  if (askedAt < secondPressUntil || window.confirm(LEAVE_COPY)) {
    allowLeaving();
    rememberPlace();
    return;
  }
  event.stopImmediatePropagation();
  walkBack(distance);
  if (performance.now() - askedAt < NO_DIALOG_MS) {
    secondPressUntil = performance.now() + SECOND_PRESS_MS;
    showNoDialogNotice();
  }
}

/**
 * Must run before Next adds its own `popstate` listener: listeners on `window`
 * fire in the order they were added, and `capture` does not change that.
 */
export function installBackGuard() {
  rememberPlace();
  window.addEventListener('popstate', onPopState);
  // Leaving was agreed to already; a full page load must not ask again.
  window.addEventListener('beforeunload', (event) => {
    if (performance.now() < leavingUntil) event.stopImmediatePropagation();
  });
  // Every entry Next writes carries a step number, so the way back is known for
  // Back, Forward and several steps at once. The Navigation API would tell the
  // same, but older Safari lacks it and WebKitGTK 2.52 reports no entries.
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = window.history[method].bind(window.history);
    window.history[method] = (data: unknown, unused: string, url?: string | URL | null) => {
      const step = place.step + (method === 'pushState' ? 1 : 0);
      // Other entries stay as they are: Next reads a state it did not write as
      // a reason to reload the page.
      const own = (data as { __NA?: boolean } | null)?.__NA === true;
      original(own ? { ...(data as object), [STEP_KEY]: step } : data, unused, url);
      place = { url: window.location.href, step };
    };
  }
}
