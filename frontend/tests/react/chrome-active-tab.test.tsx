import { render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/app/(authed-full-test)/tests/full-test-behavior', () => ({
  FullTestBehavior: () => <div data-testid="full-test-behavior-stub" />,
}));

import FullTestPage from '@/app/(authed-full-test)/tests/page';

// G02-T09 (FR-02-008) & K-D52-S008: every learner destination that a page names
// through `active` must light its own tab. Reading pages pass `active="reading"`,
// `/advanced-vocabulary` belongs to Lớp học (`class`), and `/tests` passes `active="mock"`.
beforeAll(async () => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  delete (window as any).getSupabase;
  await import('@/public/js/components/aver-chrome.js');
});

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
});

afterEach(() => {
  document.body.innerHTML = '';
  delete (window as any).__averAuthMeSingleFlight;
  vi.unstubAllGlobals();
});

function mount(active: string) {
  const chrome = document.createElement('aver-chrome');
  chrome.setAttribute('active', active);
  document.body.appendChild(chrome);
  const links = [...chrome.shadowRoot!.querySelectorAll<HTMLAnchorElement>('.nav-links a[data-tab]')];
  return {
    chrome,
    links,
    highlighted: links.filter((a) => a.classList.contains('active')).map((a) => a.dataset.tab),
    current: links.filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.dataset.tab),
  };
}

const PRIMARY_NAV = [
  { tab: 'home', href: '/home', label: 'Trang chủ' },
  { tab: 'writing', href: '/writing/dashboard', label: 'Writing' },
  { tab: 'class', href: '/course/assigned', label: 'Lớp học' },
  { tab: 'speaking', href: '/speaking', label: 'Speaking' },
  { tab: 'listening', href: '/listening', label: 'Listening' },
  { tab: 'grammar', href: '/grammar', label: 'Grammar' },
  { tab: 'vocabulary', href: '/vocabulary', label: 'Vocabulary' },
  { tab: 'reading', href: '/reading/test', label: 'Reading' },
  { tab: 'mock', href: '/tests', label: 'Thi thử' },
] as const;

it('renders all 9 canonical primary nav links with exact hrefs and labels in Shadow DOM', () => {
  const { links } = mount('home');
  expect(links.map((a) => ({
    tab: a.dataset.tab,
    href: a.getAttribute('href'),
    label: a.textContent,
  }))).toEqual([...PRIMARY_NAV]);
});

it.each(PRIMARY_NAV.map((item) => item.tab))('active="%s" highlights only that tab with a single aria-current="page"', (tab) => {
  const { highlighted, current } = mount(tab);
  expect(highlighted).toEqual([tab]);
  expect(current).toEqual([tab]);
});

it('/tests renders <aver-chrome active="mock"> with active "Thi thử" link to /tests', () => {
  const { container } = render(<FullTestPage />);
  const chrome = container.querySelector('aver-chrome');
  expect(chrome?.getAttribute('active')).toBe('mock');
  const links = [...chrome!.shadowRoot!.querySelectorAll<HTMLAnchorElement>('.nav-links a[data-tab]')];
  const mockLink = links.find((a) => a.dataset.tab === 'mock');
  expect(mockLink?.textContent).toBe('Thi thử');
  expect(mockLink?.getAttribute('href')).toBe('/tests');
  expect(mockLink?.classList.contains('active')).toBe(true);
  expect(mockLink?.getAttribute('aria-current')).toBe('page');
  expect(links.filter((a) => a.classList.contains('active')).map((a) => a.dataset.tab)).toEqual(['mock']);
  expect(links.filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.dataset.tab)).toEqual(['mock']);
});

it('an unknown active value highlights no tab and emits no aria-current', () => {
  const { highlighted, current } = mount('my-class');
  expect(highlighted).toEqual([]);
  expect(current).toEqual([]);
});

it('renders zero locked spans in Shadow DOM and keeps Reading unlocked on /reading/test', () => {
  const { chrome } = mount('reading');
  const shadow = chrome.shadowRoot!;
  expect(shadow.querySelectorAll('span.locked')).toHaveLength(0);
  const readingLink = shadow.querySelector<HTMLAnchorElement>('.nav-links a[data-tab="reading"]');
  expect(readingLink?.getAttribute('href')).toBe('/reading/test');
  expect(readingLink?.textContent).toBe('Reading');
});

it('injects moderate prefetch speculationrules targeting /reading/test instead of /reading/vocab', () => {
  const origSupports = (HTMLScriptElement as unknown as { supports?: (type: string) => boolean }).supports;
  (HTMLScriptElement as unknown as { supports?: (type: string) => boolean }).supports = (type) => type === 'speculationrules';
  document.head.querySelectorAll('script[data-aver-speculation]').forEach((el) => el.remove());
  try {
    mount('home');
    const ruleScript = document.head.querySelector('script[type="speculationrules"][data-aver-speculation]');
    expect(ruleScript).toBeTruthy();
    const parsed = JSON.parse(ruleScript!.textContent || '{}');
    expect(Array.isArray(parsed.prefetch)).toBe(true);
    expect(parsed.prefetch[0].eagerness).toBe('moderate');
    const targets = parsed.prefetch[0].where.or.map((entry: { href_matches?: string }) => entry.href_matches);
    expect(targets).toContain('/reading/test');
    expect(targets).not.toContain('/reading/vocab');
    expect(targets).not.toContain('/pages/practice.html');
    expect(targets).not.toContain('/pages/admin');
  } finally {
    document.head.querySelectorAll('script[data-aver-speculation]').forEach((el) => el.remove());
    if (origSupports === undefined) {
      delete (HTMLScriptElement as unknown as { supports?: (type: string) => boolean }).supports;
    } else {
      (HTMLScriptElement as unknown as { supports?: (type: string) => boolean }).supports = origSupports;
    }
  }
});
