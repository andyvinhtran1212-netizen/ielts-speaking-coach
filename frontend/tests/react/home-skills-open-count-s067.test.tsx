import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeBehavior } from '@/app/(authed-home)/home/home-behavior';
import { HomeShell } from '@/app/(authed-home)/home/page-shell';

interface StudentPermissionsPayload {
  writing: boolean;
  speaking_practice_single: boolean;
  speaking_practice_part: boolean;
  speaking_practice_full: boolean;
  is_admin_override: boolean;
}

const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: { id: 'home-s067-a' } as { id: string } | null,
}));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  auth.status = 'signed-in';
  auth.user = { id: 'home-s067-a' };
  window.history.replaceState(null, '', '/home');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

describe('K-D52-S067: /home v1 counts actual unlocked/open skills from API permissions', () => {
  it('shows "Đang kiểm tra…" before permissions resolve, then renders "5 kỹ năng đang mở" when Writing is locked and matches unlocked card count', async () => {
    const permsGate = deferred<StudentPermissionsPayload>();
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/home-summary') {
            return { student: { name: 'An' }, totals: { speaking_sessions: 1, writing_essays: 0 }, skills: {} };
          }
          if (path === '/api/student/permissions') return permsGate.promise;
          return {};
        }),
      },
    });

    const { container } = render(<><HomeShell /><HomeBehavior /></>);
    const meta = container.querySelector('#skills-open-count')!;
    expect(meta.textContent).toBe('Đang kiểm tra…');

    permsGate.resolve({
      writing: false,
      speaking_practice_single: true,
      speaking_practice_part: true,
      speaking_practice_full: true,
      is_admin_override: false,
    });
    await waitFor(() => expect(meta.textContent).toBe('5 kỹ năng đang mở'));
    expect(container.querySelectorAll('.skill-grid .skill-card[data-locked="true"]')).toHaveLength(1);
    expect(container.querySelectorAll('.skill-grid .skill-card:not(.coming-soon)')).toHaveLength(5);
  });

  it('excludes Speaking from open count and marks Speaking card practice-locked when all three speaking modes are false', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/home-summary') {
            return {
              student: { name: 'Dung' },
              skills: {
                speaking: {
                  status: 'active',
                  last_band: 6.5,
                  sessions_count: 2,
                  primary_cta: 'Luyện tiếp',
                  primary_cta_url: '/speaking',
                },
              },
            };
          }
          if (path === '/api/student/permissions') {
            return {
              writing: true,
              speaking_practice_single: false,
              speaking_practice_part: false,
              speaking_practice_full: false,
              is_admin_override: false,
            };
          }
          return {};
        }),
      },
    });

    const { container } = render(<><HomeShell /><HomeBehavior /></>);
    const meta = container.querySelector('#skills-open-count')!;
    await waitFor(() => expect(meta.textContent).toBe('5 kỹ năng đang mở'));
    const speakingCard = container.querySelector<HTMLElement>('.skill-grid .skill-card[data-skill="speaking"]')!;
    expect(speakingCard.dataset.practiceLocked).toBe('true');
    expect(speakingCard.querySelector('.js-cta')?.textContent).toBe('Xem lịch sử');
    expect(speakingCard.querySelector('.js-sub')?.textContent).toContain('chưa kích hoạt');
    expect(speakingCard.getAttribute('role')).toBe('link');
  });

  it('counts Speaking as one open skill and keeps its practice CTA active when at least one speaking mode is granted', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/home-summary') {
            return {
              student: { name: 'Hoa' },
              skills: {
                speaking: {
                  status: 'active',
                  last_band: 6.5,
                  sessions_count: 2,
                  primary_cta: 'Luyện tiếp',
                  primary_cta_url: '/speaking',
                },
              },
            };
          }
          if (path === '/api/student/permissions') {
            return {
              writing: true,
              speaking_practice_single: false,
              speaking_practice_part: true,
              speaking_practice_full: false,
              is_admin_override: false,
            };
          }
          return {};
        }),
      },
    });

    const { container } = render(<><HomeShell /><HomeBehavior /></>);
    const meta = container.querySelector('#skills-open-count')!;
    await waitFor(() => expect(meta.textContent).toBe('6 kỹ năng đang mở'));
    const speakingCard = container.querySelector<HTMLElement>('.skill-grid .skill-card[data-skill="speaking"]')!;
    expect(speakingCard.dataset.practiceLocked).toBeUndefined();
    expect(speakingCard.querySelector('.js-cta')?.textContent).toBe('Luyện tiếp');
  });

  it('excludes coming_soon skills and renders a neutral label without "đang mở" when permissions fails', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/home-summary') {
            return {
              student: { name: 'Binh' },
              skills: { reading: { status: 'coming_soon' } },
            };
          }
          if (path === '/api/student/permissions') throw new Error('perms 500');
          return {};
        }),
      },
    });

    const { container } = render(<><HomeShell /><HomeBehavior /></>);
    const meta = container.querySelector('#skills-open-count')!;
    await waitFor(() => expect(meta.textContent).toBe('5 kỹ năng'));
    expect(meta.textContent).not.toMatch(/đang mở/i);
  });

  it('shows "—" on home-summary error, resets on account switch, and updates to "6 kỹ năng đang mở" for full-access account', async () => {
    let failSummary = true;
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/home-summary') {
            if (failSummary) throw new Error('503');
            return { student: { name: 'Chi' }, skills: {} };
          }
          if (path === '/api/student/permissions') {
            const full = auth.user?.id === 'home-s067-b';
            return {
              writing: full,
              speaking_practice_single: full,
              speaking_practice_part: full,
              speaking_practice_full: full,
              is_admin_override: false,
            };
          }
          return {};
        }),
      },
    });

    const view = render(<><HomeShell /><HomeBehavior /></>);
    const meta = () => view.container.querySelector('#skills-open-count')!;
    await waitFor(() => expect(meta().textContent).toBe('—'));

    failSummary = false;
    fireEvent.click(view.container.querySelector('.error-banner-retry')!);
    await waitFor(() => expect(meta().textContent).toBe('4 kỹ năng đang mở'));

    auth.user = { id: 'home-s067-b' };
    view.rerender(<><HomeShell /><HomeBehavior /></>);
    await waitFor(() => expect(meta().textContent).toBe('6 kỹ năng đang mở'));
  });
});
