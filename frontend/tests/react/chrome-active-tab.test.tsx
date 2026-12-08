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

it.each(['reading', 'class', 'listening', 'mock'])('active="%s" highlights only that tab', (tab) => {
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
});

it('an unknown active value highlights no tab', () => {
  const { highlighted } = mount('my-class');
  expect(highlighted).toEqual([]);
});
