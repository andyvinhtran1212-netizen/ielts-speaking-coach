import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import { FullTestCreditNotice } from '@/components/learner/full-test-credit-notice';
import { formatFullTestCreditNotice, parseInsufficientCredits402 } from '@/lib/full-test-credits';

function installApi(apiGet: (path: string) => Promise<unknown>) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: apiGet },
  });
}

async function runtimeReady() {
  await act(async () => { window.dispatchEvent(new Event('aver:supabase-runtime-ready')); });
}

function renderPanel(apiGet?: (path: string) => Promise<unknown>) {
  if (apiGet) installApi(apiGet);
  return render(
    <aside className="fulltest-start-panel">
      <p id="ft-error" className="tab-error mb-3"></p>
      <FullTestCreditNotice />
      <button id="ft-start" type="button">Bắt đầu</button>
    </aside>,
  );
}

/** The notice is on screen before the effect that ties it to the button has run. */
async function tiedStartButton() {
  const btn = document.getElementById('ft-start') as HTMLButtonElement;
  await waitFor(() => expect(btn.getAttribute('aria-describedby') ?? '').toContain('ft-credit-notice'));
  return btn;
}

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('renders nothing and leaves button enabled when unmetered', async () => {
  renderPanel(async () => ({ metered: false }));
  await waitFor(() => {
    const btn = document.getElementById('ft-start') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute('aria-describedby')).toBeNull();
  });
  expect(screen.queryByRole('status')).toBeNull();
});

it('shows info notice and keeps button enabled when credits are sufficient', async () => {
  renderPanel(async () => ({ metered: true, required: 6, balance: 8, credit_source: 'online' }));
  await screen.findByText('Full Test dùng 6 lượt chấm AI. Bạn còn 8 lượt Speaking.');
  const btn = await tiedStartButton();
  expect(btn.disabled).toBe(false);
});

it('disables start button with teacher note and part hint when class credits are insufficient', async () => {
  renderPanel(async () => ({ metered: true, required: 6, balance: 3, credit_source: 'class' }));
  const notice = await screen.findByRole('status');
  expect(notice.textContent).toContain('Full Test cần 6 lượt chấm AI, bạn còn 3 lượt Speaking.');
  expect(notice.textContent).toContain('Liên hệ giáo viên để được cấp thêm.');
  expect(notice.textContent).toContain('Bạn vẫn luyện từng Part được.');
  expect(screen.queryByRole('link')).toBeNull();
  const btn = await tiedStartButton();
  expect(btn.disabled).toBe(true);
});

it('disables start button with /account link and no part hint when online balance is 0', async () => {
  renderPanel(async () => ({ metered: true, required: 6, balance: 0, credit_source: 'online' }));
  const notice = await screen.findByRole('status');
  expect(notice.textContent).toContain('Full Test cần 6 lượt chấm AI, bạn còn 0 lượt Speaking.');
  expect(notice.textContent).not.toContain('Bạn vẫn luyện từng Part được.');
  const link = screen.getByRole('link', { name: 'Xem khoá học và lượt AI' });
  expect(link.getAttribute('href')).toBe('/account');
  expect((await tiedStartButton()).disabled).toBe(true);
});

it('reads the credits once when api.js arrives after the panel (D-882)', async () => {
  renderPanel();
  expect(screen.queryByRole('status')).toBeNull();
  const get = vi.fn(async () => ({ metered: true, required: 6, balance: 3, credit_source: 'class' }));
  installApi(get);
  await runtimeReady();
  expect((await screen.findByRole('status')).textContent).toContain('bạn còn 3 lượt Speaking.');
  expect(get.mock.calls).toEqual([['/sessions/full-test-credits']]);
  expect((document.getElementById('ft-start') as HTMLButtonElement).disabled).toBe(true);
});

it('reads on mount without waiting for the event when api.js is already there', async () => {
  const get = vi.fn(async () => ({ metered: true, required: 6, balance: 8, credit_source: 'online' }));
  renderPanel(get);
  await screen.findByRole('status');
  expect(get).toHaveBeenCalledTimes(1);
});

it('keeps the start button usable when the late read fails', async () => {
  renderPanel();
  installApi(vi.fn(async () => { throw new Error('down'); }));
  await runtimeReady();
  expect(screen.queryByRole('status')).toBeNull();
  expect((document.getElementById('ft-start') as HTMLButtonElement).disabled).toBe(false);
});

it('does not read after the learner has left the page', async () => {
  const { unmount } = renderPanel();
  const get = vi.fn(async () => ({ metered: false }));
  installApi(get);
  unmount();
  await runtimeReady();
  expect(get).not.toHaveBeenCalled();
});

it('parses 402 insufficient_credits payload cleanly without "Lỗi:" prefix', () => {
  const parsed = parseInsufficientCredits402({
    status: 402,
    detail: {
      error_code: 'insufficient_credits',
      required: 6,
      balance: 2,
      credit_source: 'online',
    },
  });
  expect(parsed).toEqual({ required: 6, balance: 2, creditSource: 'online' });
  const notice = formatFullTestCreditNotice({ metered: true, ...parsed! });
  expect(notice?.text).toBe('Full Test cần 6 lượt chấm AI, bạn còn 2 lượt Speaking.');
  expect(notice?.text).not.toContain('Lỗi:');
  expect(notice?.partHint).toBe('Bạn vẫn luyện từng Part được.');
  expect(notice?.linkHref).toBe('/account');
});
