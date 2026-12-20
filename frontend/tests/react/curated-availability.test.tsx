import React from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { CuratedAvailabilityBadge } from '@/components/curated-availability-badge';
import AdminVocabPage from '@/app/(authed-admin)/(vocab)/admin/vocab/page';

vi.mock('@/lib/browser-api', () => ({ getBrowserJson: (...args: any[]) => window.api.getWith(...args) }));
vi.mock('@/components/admin-access-gate', () => ({ AdminAccessGate: ({ children }: any) => children }));

beforeAll(async () => {
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  await import('@/public/js/components/aver-admin-chrome.js');
});
beforeEach(() => {
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { user: { email: 'admin@example.test' } } } }) } });
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; vi.restoreAllMocks(); });

for (const ready of [false, true]) {
  it(`labels the menu and exactly two hub cards when schema ready=${ready}`, async () => {
    const getWith = vi.fn(() => Promise.resolve({ available: ready }));
    (window as any).api = { getWith };
    const { container } = render(<AdminVocabPage />);
    const chrome = container.querySelector('aver-admin-chrome')!;
    const menu = chrome.shadowRoot!.querySelector('details [data-subsection="curated"]')!;
    expect(menu.closest('details')!.querySelector('summary')?.textContent).toBe('Thí điểm & QA');
    await waitFor(() => expect(getWith).toHaveBeenCalledTimes(3));
    await waitFor(() => {
      expect(menu.textContent?.includes('Chưa khả dụng')).toBe(!ready);
      expect(screen.queryAllByText('Chưa khả dụng')).toHaveLength(ready ? 0 : 2);
    });
    expect(menu.getAttribute('href')).toBe('/admin/vocab/curated');
    for (const href of ['/admin/vocab/curated', '/admin/vocab/pilot-metrics']) {
      expect(container.querySelector(`a[href="${href}"]`)?.textContent?.includes(ready ? 'THÍ ĐIỂM' : 'Chưa khả dụng')).toBe(true);
    }
    // Reactive sidebar redraw keeps the capability label.
    chrome.setAttribute('subsection', 'curated');
    await waitFor(() => expect(chrome.shadowRoot!.querySelector('[data-curated-availability]')?.textContent).toBe(ready ? '' : 'Chưa khả dụng'));
    expect(getWith).toHaveBeenCalledTimes(3);
  });
}

it('shows a visible lookup failure without inventing a missing-schema result', async () => {
  (window as any).api = { getWith: vi.fn().mockRejectedValue({ status: 503, detail: 'network failure' }) };
  render(<CuratedAvailabilityBadge />);
  expect(await screen.findByText('Không kiểm tra được khả dụng')).toBeTruthy();
  expect(screen.queryByText('Chưa khả dụng')).toBeNull();
});

it('treats 503 feature_unavailable and malformed shapes as lookup failures, not unavailable', async () => {
  (window as any).api = { getWith: vi.fn().mockRejectedValue({ status: 503, detail: { error_code: 'feature_unavailable' } }) };
  const first = render(<CuratedAvailabilityBadge />);
  expect(await screen.findByText('Không kiểm tra được khả dụng')).toBeTruthy();
  expect(screen.queryByText('Chưa khả dụng')).toBeNull();
  first.unmount();

  (window as any).api = { getWith: vi.fn().mockResolvedValue({ available: 'false' }) };
  render(<CuratedAvailabilityBadge />);
  expect(await screen.findByText('Không kiểm tra được khả dụng')).toBeTruthy();
  expect(screen.queryByText('Chưa khả dụng')).toBeNull();
});

it('defers lookup on non-Vocab pages until Thí điểm & QA expands, then shares across redraws', async () => {
  let resolve!: (value: { available: boolean }) => void;
  const getWith = vi.fn(() => new Promise<{ available: boolean }>((ok) => { resolve = ok; }));
  (window as any).api = { getWith };
  const chrome = document.createElement('aver-admin-chrome');
  chrome.setAttribute('active', 'overview');
  document.body.append(chrome);
  chrome.setAttribute('active', 'grammar');
  chrome.setAttribute('active', 'users');
  await waitFor(() => expect(chrome.shadowRoot!.querySelector('details [data-curated-availability]')).toBeTruthy());
  expect(getWith).not.toHaveBeenCalled();

  const details = chrome.shadowRoot!.querySelector('[data-curated-availability]')!.closest('details') as HTMLDetailsElement;
  details.open = true;
  details.dispatchEvent(new Event('toggle'));
  await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));

  chrome.setAttribute('active', 'error-logs');
  resolve({ available: false });
  await waitFor(() => expect(chrome.shadowRoot!.querySelector('[data-curated-availability]')?.textContent).toBe('Chưa khả dụng'));
  expect(getWith).toHaveBeenCalledTimes(1);
  chrome.remove();
});

it('rebinds Thí điểm & QA toggle after detach and reinsert on non-Vocab pages', async () => {
  const getWith = vi.fn(() => Promise.resolve({ available: false }));
  (window as any).api = { getWith };
  const chrome = document.createElement('aver-admin-chrome');
  chrome.setAttribute('active', 'overview');
  document.body.append(chrome);
  expect(getWith).not.toHaveBeenCalled();

  chrome.remove();
  document.body.append(chrome);
  expect(getWith).not.toHaveBeenCalled();

  const details = chrome.shadowRoot!.querySelector('[data-curated-availability]')!.closest('details') as HTMLDetailsElement;
  details.open = true;
  details.dispatchEvent(new Event('toggle'));
  await waitFor(() => expect(getWith).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(chrome.shadowRoot!.querySelector('[data-curated-availability]')?.textContent).toBe('Chưa khả dụng'));
  chrome.remove();
});
