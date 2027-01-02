import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/speaking',
}));

const authState = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1', email: 'a@x.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));

const learnerMe = vi.hoisted(() => ({ value: { status: 'ready', me: { permissions: [] } } as any }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: any) => <main>{children}</main>,
  useLearnerMe: () => learnerMe.value,
}));
vi.mock('@/lib/use-full-test-gate', () => ({
  useFullTestGate: () => ({ decision: 'allowed', minViewportPx: 768, width: 1280, narrowDuringAttempt: false }),
  useReportFullTestPhoneBlocked: () => undefined,
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { SpeakingFullTest } from '@/components/learner/speaking-setup/speaking-full-test';
import { SpeakingTopics } from '@/components/learner/speaking-setup/speaking-topics';
import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.history.replaceState(null, '', '/speaking?tab=partbpart');
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async () => ({})),
      getWith: vi.fn(async () => []),
      post: vi.fn(async () => ({})),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
  delete (window as any).WC;
});

describe('1444 expired code notices', () => {
  it('SpeakingTopics shows expired-code copy and /activate + /account links when expired_scopes has Speaking', async () => {
    learnerMe.value = {
      status: 'ready',
      me: {
        permissions: [],
        permissions_unavailable: false,
        expired_scopes: { practice_part: '2027-06-12' },
      },
    };
    render(<SpeakingTopics accountId="u-1" />);
    expect(await screen.findByText('Mã kích hoạt của bạn đã hết hạn')).toBeTruthy();
    expect(screen.getByText('Mã hết hạn ngày 12/06/2027 nên phần này đang khoá. Liên hệ giáo viên để nhận mã mới.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Nhập mã mới' }).getAttribute('href')).toBe('/activate');
    expect(screen.getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
  });

  it('SpeakingTopics keeps original locked copy when expired_scopes is absent', async () => {
    learnerMe.value = {
      status: 'ready',
      me: { permissions: [], permissions_unavailable: false },
    };
    render(<SpeakingTopics accountId="u-1" />);
    expect(await screen.findByText('Gói truy cập của bạn không bao gồm phần luyện này. Liên hệ admin để nâng cấp.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Nhập mã mới' })).toBeNull();
  });

  it('SpeakingFullTest shows expired-code copy and /activate + /account links when practice_full expired', async () => {
    learnerMe.value = {
      status: 'ready',
      me: {
        permissions: [],
        permissions_unavailable: false,
        expired_scopes: { practice_full: '2027-06-12' },
      },
    };
    render(<SpeakingFullTest accountId="u-1" />);
    expect(await screen.findByText('Mã kích hoạt của bạn đã hết hạn')).toBeTruthy();
    expect(screen.getByText('Mã hết hạn ngày 12/06/2027 nên phần này đang khoá. Liên hệ giáo viên để nhận mã mới.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Nhập mã mới' }).getAttribute('href')).toBe('/activate');
    expect(screen.getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
  });

  it('Writing preview banner shows expired-code copy for expired writing, and keeps default copy for speaking-only expiry', async () => {
    Object.defineProperty(window, 'WritingSubmitReceipt', {
      configurable: true,
      value: { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() },
    });
    Object.defineProperty(window, 'WC', {
      configurable: true,
      value: { escapeHtml: (v: unknown) => String(v ?? '') },
    });

    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/student/permissions') {
        return {
          writing: false,
          permissions_unavailable: false,
          expired_scopes: { writing: '2027-06-12' },
        };
      }
      if (path === '/api/writing/my-assignments' || path === '/api/writing/my-essays') return [];
      return {};
    });
    window.api = { get: vi.fn(async (p: string) => getWith(p)), getWith, post: vi.fn() };

    const first = render(<><WritingShell /><WritingBehavior /></>);
    const banner = document.getElementById('writing-preview-banner')!;
    await waitFor(() => expect(banner.classList.contains('hidden')).toBe(false));
    expect(within(banner).getByText('Mã kích hoạt của bạn đã hết hạn')).toBeTruthy();
    expect(within(banner).getByText('Mã hết hạn ngày 12/06/2027 nên phần này đang khoá. Liên hệ giáo viên để nhận mã mới.')).toBeTruthy();
    expect(within(banner).getByRole('link', { name: 'Nhập mã mới' }).getAttribute('href')).toBe('/activate');
    expect(within(banner).getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
    first.unmount();

    // Speaking-only expired code -> default Writing preview copy, no "Nhập mã mới" button
    const getWithSpkOnly = vi.fn(async (path: string) => {
      if (path === '/api/student/permissions') {
        return {
          writing: false,
          permissions_unavailable: false,
          expired_scopes: { practice_part: '2027-06-12' },
        };
      }
      if (path === '/api/writing/my-assignments' || path === '/api/writing/my-essays') return [];
      return {};
    });
    window.api = { get: vi.fn(async (p: string) => getWithSpkOnly(p)), getWith: getWithSpkOnly, post: vi.fn() };

    render(<><WritingShell /><WritingBehavior /></>);
    const banner2 = document.getElementById('writing-preview-banner')!;
    await waitFor(() => expect(banner2.classList.contains('hidden')).toBe(false));
    expect(within(banner2).getByText('Chế độ xem trước')).toBeTruthy();
    expect(within(banner2).queryByRole('link', { name: 'Nhập mã mới' })).toBeNull();
  });
});
