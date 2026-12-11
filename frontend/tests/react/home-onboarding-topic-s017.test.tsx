import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeBehavior } from '@/app/(authed-home)/home/home-behavior';
import { HomeShell } from '@/app/(authed-home)/home/page-shell';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-s017' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function mockHomeApi() {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/api/student/home-summary') {
          return {
            student: { name: 'Lan' },
            totals: { speaking_sessions: 0, writing_essays: 0 },
            skills: {},
          };
        }
        if (path === '/api/student/permissions') return { writing: true };
        return { has_class: false };
      }),
    },
  });
}

describe('K-D52-S017: /home v1 reads ?first_topic= safely and renders Speaking suggestion banner', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/home');
    mockHomeApi();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).api;
    window.history.replaceState(null, '', '/');
  });

  it('shows the chosen onboarding topic banner with /speaking CTA and keeps #greeting-name intact', async () => {
    window.history.replaceState(null, '', '/home?first_topic=technology');
    const { container } = render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );

    const banner = await screen.findByRole('region', { name: 'Gợi ý chủ đề Speaking' });
    expect(banner.hidden).toBe(false);
    expect(within(banner).getByText('Chủ đề mở đầu bạn đã chọn')).toBeTruthy();
    expect(within(banner).getByText('Công nghệ & Xã hội số')).toBeTruthy();
    // D-103 (ONBOARDING-PROMISE-COPY-1): truthful banner copy includes topic label without "đã sẵn sàng".
    expect(within(banner).getByText('Vào Speaking và chọn một đề thuộc chủ đề Công nghệ & Xã hội số để bắt đầu buổi đầu tiên.')).toBeTruthy();
    expect(within(banner).queryByText(/đã sẵn sàng/)).toBeNull();
    const cta = within(banner).getByRole('link', { name: 'Vào luyện Speaking →' });
    expect(cta.getAttribute('href')).toBe('/speaking');
    await waitFor(() => expect(container.querySelector('#greeting-name')?.textContent).toBe('Lan'));
  });

  it('dismisses the banner and removes first_topic from URL while preserving other query params', async () => {
    window.history.replaceState(null, '', '/home?from=onboarding&first_topic=work');
    render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );

    const banner = await screen.findByRole('region', { name: 'Gợi ý chủ đề Speaking' });
    expect(within(banner).getByText('Công việc & Nghề nghiệp')).toBeTruthy();

    fireEvent.click(within(banner).getByRole('button', { name: 'Đóng gợi ý chủ đề' }));

    expect(screen.queryByRole('region', { name: 'Gợi ý chủ đề Speaking' })).toBeNull();
    expect(window.location.search).toBe('?from=onboarding');
  });

  it('keeps the banner dismissed across "Thử lại" error recovery', async () => {
    let summaryCalls = 0;
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/home-summary') {
            summaryCalls += 1;
            if (summaryCalls === 1) throw new Error('503 temporary');
            return { student: { name: 'Lan' }, totals: { speaking_sessions: 1, writing_essays: 0 }, skills: {} };
          }
          if (path === '/api/student/permissions') return { writing: true };
          return { has_class: false };
        }),
      },
    });
    window.history.replaceState(null, '', '/home?first_topic=education');
    render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );

    const banner = await screen.findByRole('region', { name: 'Gợi ý chủ đề Speaking' });
    fireEvent.click(within(banner).getByRole('button', { name: 'Đóng gợi ý chủ đề' }));
    expect(screen.queryByRole('region', { name: 'Gợi ý chủ đề Speaking' })).toBeNull();

    const retryBtn = await screen.findByRole('button', { name: 'Thử lại' });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(document.querySelector('#greeting-name')?.textContent).toBe('Lan'));
    expect(screen.queryByRole('region', { name: 'Gợi ý chủ đề Speaking' })).toBeNull();
  });

  it.each([
    '/home',
    '/home?first_topic=',
    '/home?first_topic=unknown',
    '/home?first_topic=%3Cscript%3Ealert(1)%3C%2Fscript%3E',
    '/home?first_topic=javascript%3Aalert(1)',
    '/home?first_topic=%E0%A4%A',
  ])('fails closed and hides banner for %s', async (url) => {
    window.history.replaceState(null, '', url);
    render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );

    await waitFor(() => expect(document.querySelector('#greeting-name')?.textContent).toBe('Lan'));
    expect(screen.queryByRole('region', { name: 'Gợi ý chủ đề Speaking' })).toBeNull();
  });
});
