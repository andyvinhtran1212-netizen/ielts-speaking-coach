import { act, render } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ChromeNavigationBridge } from '@/components/chrome-navigation-bridge';

const router = vi.hoisted(() => ({ push: vi.fn(), prefetch: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/public/js/theme-toggle.js', () => ({ bindToggleButton: () => () => {} }));
vi.mock('@/public/js/components/perf-hints.js', () => ({ installPerfResourceHints: () => {} }));

beforeAll(async () => {
  Object.assign(window, {
    getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }),
  });
  await import('@/public/js/components/aver-admin-chrome.js');
});

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

function mount(active = 'overview', subsection?: string) {
  const chrome = document.createElement('aver-admin-chrome');
  chrome.setAttribute('active', active);
  if (subsection) chrome.setAttribute('subsection', subsection);
  document.body.append(chrome);
  return { chrome, root: chrome.shadowRoot! };
}

it('renders one closed QA disclosure on initial mount and after a fresh page mount', () => {
  const { chrome, root } = mount();
  expect(root.querySelectorAll('details')).toHaveLength(1);
  const qa = root.querySelector('details')!;
  expect(qa.open).toBe(false);
  expect(qa.querySelector('summary')?.textContent).toBe('Thí điểm & QA');
  expect(qa.querySelectorAll('a')).toHaveLength(6);
  qa.querySelector('summary')!.click();
  expect(qa.open).toBe(true);
  qa.querySelector('summary')!.click();
  expect(qa.open).toBe(false);
  qa.open = true;
  chrome.remove();
  expect(mount().root.querySelector('details')!.open).toBe(false);
});

it.each([
  ['vocab', 'curated', '/admin/vocab/curated'],
  ['vocab', 'pilot-metrics', '/admin/vocab/pilot-metrics'],
  ['vocab', 'd1-curation', '/admin/vocab/d1-curation'],
  ['vocab', 'exercises', '/admin/vocab/exercises'],
  ['vocab', 'lemmas', '/admin/vocab/lemmas'],
  ['grammar', 'recommend-test', '/admin/grammar/recommend-test'],
])('preserves the %s/%s page contract and href after moving the tool', (active, subsection, href) => {
  const { chrome, root } = mount(active, subsection);
  const current = root.querySelector('details a[aria-current="page"]')!;
  expect(current.getAttribute('href')).toBe(href);
  expect(current.getAttribute('data-section')).toBe(active);
  expect(current.getAttribute('data-subsection')).toBe(subsection);
  expect(root.querySelectorAll('a[aria-current="page"]')).toHaveLength(1);
  expect(root.querySelector('details')!.open).toBe(false);
  chrome.setAttribute('subsection', 'invalid');
  expect(root.querySelector('details a.active')).toBeNull();
  chrome.setAttribute('subsection', subsection);
  expect(root.querySelector('details a[aria-current="page"]')!.getAttribute('href')).toBe(href);
});

it('keeps ordinary Vocab children active and moved Grammar tools inactive', () => {
  const { root } = mount('vocab', 'sets');
  expect(root.querySelector('a[aria-current="page"]')!.getAttribute('href')).toBe('/admin/vocab/sets');
  expect(root.querySelector('details a.active')).toBeNull();
});

it('closes the mobile drawer after a QA link click, including after reconnect', () => {
  const { chrome, root } = mount();
  chrome.remove();
  document.body.append(chrome);
  root.getElementById('hamburger')!.click();
  expect(chrome.getAttribute('data-mobile-open')).toBe('1');
  root.querySelector('summary')!.click();
  const link = root.querySelector<HTMLAnchorElement>('details a')!;
  link.addEventListener('click', (event) => event.preventDefault());
  link.click();
  expect(chrome.hasAttribute('data-mobile-open')).toBe(false);
  expect(document.body.style.overflow).toBe('');
});

it('traps mobile focus at the summary when closed and the final tool when open', () => {
  // Chromium reports rectangles for links inside closed details even though
  // they cannot receive focus. jsdom has no layout, so reproduce those rects.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
    return (this.id === 'collapse-btn' ? [] : [new DOMRect(0, 0, 100, 32)]) as unknown as DOMRectList;
  });
  const { chrome, root } = mount();
  chrome.setAttribute('data-mobile-open', '1');
  const summary = root.querySelector('summary')!;
  const first = root.querySelector<HTMLAnchorElement>('a[data-section="overview"]')!;
  const last = root.querySelector<HTMLAnchorElement>('details a:last-child')!;
  const tab = (shiftKey = false) => document.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Tab', shiftKey, bubbles: true, cancelable: true,
  }));

  summary.focus();
  tab();
  expect(root.activeElement).toBe(first);
  tab(true);
  expect(root.activeElement).toBe(summary);
  root.querySelector('details')!.open = true;
  last.focus();
  tab();
  expect(root.activeElement).toBe(first);
  tab(true);
  expect(root.activeElement).toBe(last);
});

// UIBASE-0056 FR-015 (G03-T12): the bridge keeps App Router navigation inside
// one UI tree, and leaves a click that crosses the v1 / v2 boundary to the
// browser, so the legacy and "Bản in" stylesheets never share a document.
describe('ChromeNavigationBridge at the v1 / v2 boundary', () => {
  afterEach(() => {
    router.push.mockReset();
    router.prefetch.mockReset();
    window.history.replaceState(null, '', '/');
  });

  function clickChromeLink(from: string, href: string) {
    window.history.replaceState(null, '', from);
    const { root } = mount();
    render(<ChromeNavigationBridge />);
    const link = document.createElement('a');
    link.href = href;
    root.append(link);
    let nativeKept: boolean | undefined;
    // Record what the bridge decided, then stop jsdom's own navigation.
    const settle = (event: Event) => { nativeKept = !event.defaultPrevented; event.preventDefault(); };
    document.addEventListener('click', settle);
    act(() => {
      link.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, composed: true }));
      link.click();
    });
    document.removeEventListener('click', settle);
    return nativeKept;
  }

  it('soft-navigates between two v1 routes', () => {
    expect(clickChromeLink('/admin', '/admin/users')).toBe(false);
    expect(router.push).toHaveBeenCalledWith('/admin/users');
    expect(router.prefetch).toHaveBeenCalledWith('/admin/users');
  });

  it.each([
    ['/admin', '/profile/v2-pilot'],
    ['/vocabulary/flashcards/study', '/ui-library?tab=1'],
    ['/profile/v2-pilot', '/vocabulary/flashcards/study'],
    ['/ui-library/', '/admin/users'],
  ])('leaves %s → %s to a full page load', (from, href) => {
    expect(clickChromeLink(from, href)).toBe(true);
    expect(router.push).not.toHaveBeenCalled();
    expect(router.prefetch).not.toHaveBeenCalled();
  });

  it('soft-navigates between two v2 routes', () => {
    expect(clickChromeLink('/ui-library', '/profile/v2-pilot')).toBe(false);
    expect(router.push).toHaveBeenCalledWith('/profile/v2-pilot');
  });
});

it('header "Tìm nhanh" button asks the React palette to open (G09-T19)', () => {
  const { root } = mount();
  const button = root.getElementById('quick-search') as HTMLButtonElement;
  expect(button.getAttribute('aria-haspopup')).toBe('dialog');
  const opened = vi.fn();
  window.addEventListener('aver:quick-search-open', opened);
  button.click();
  window.removeEventListener('aver:quick-search-open', opened);
  expect(opened).toHaveBeenCalledTimes(1);
});

it('renders the Writing "Hàng chờ giáo viên" sidebar link pointing to /admin/writing/instructor-queue (K-D52-S101)', () => {
  const { chrome, root } = mount('writing');
  const link = root.querySelector<HTMLAnchorElement>(
    'a[data-section="writing"][data-subsection="instructor-queue"]',
  );
  expect(link).toBeTruthy();
  expect(link?.getAttribute('href')).toBe('/admin/writing/instructor-queue');
  expect(link?.getAttribute('aria-label')).toBe('Hàng chờ giáo viên');
  expect(link?.textContent?.trim()).toBe('Hàng chờ giáo viên');

  chrome.remove();
  const activeMount = mount('writing', 'instructor-queue');
  expect(activeMount.root.querySelectorAll('a[aria-current="page"]')).toHaveLength(1);
  const current = activeMount.root.querySelector<HTMLAnchorElement>('a[aria-current="page"]');
  expect(current?.getAttribute('href')).toBe('/admin/writing/instructor-queue');
  expect(current?.getAttribute('data-subsection')).toBe('instructor-queue');
  expect(current?.textContent?.trim()).toBe('Hàng chờ giáo viên');
});
