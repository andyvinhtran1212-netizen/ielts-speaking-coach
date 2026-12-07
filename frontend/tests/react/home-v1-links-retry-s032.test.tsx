import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeBehavior } from '@/app/(authed-home)/home/home-behavior';
import { HomeShell } from '@/app/(authed-home)/home/page-shell';

const authState = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-s032-a' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

let navigatedTo = '';

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-s032-a' };
  navigatedTo = '';
  window.history.replaceState(null, '', '/home');
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...window.location,
      get href() { return navigatedTo || 'http://localhost/home'; },
      set href(v: string) { navigatedTo = v; },
      replace: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S032: /home v1 quick links, Speaking last session CTA, and error retry', () => {
  it('exposes /progress and /practice navigation links on HomeShell', () => {
    render(<HomeShell />);
    const progressLink = screen.getByRole('link', { name: /Tiến độ học tập/ });
    const practiceLink = screen.getByRole('link', { name: /Trung tâm luyện tập/ });
    expect(progressLink.getAttribute('href')).toBe('/progress');
    expect(practiceLink.getAttribute('href')).toBe('/practice');
  });

  it('surfaces Speaking last completed session link (/result?id=...) without nested role="link"', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/permissions') return { writing: true };
          if (path === '/api/student/home-summary') {
            return {
              student: { name: 'Linh' },
              totals: { speaking_sessions: 4, writing_essays: 0 },
              skills: {
                speaking: {
                  status: 'active',
                  last_band: 6.5,
                  sessions_count: 4,
                  last_session_id: 'sess-done-1',
                  last_session_status: 'completed',
                  last_session_url: '/result?id=sess-done-1',
                  primary_cta: 'Luyện tiếp',
                  primary_cta_url: '/speaking',
                },
              },
            };
          }
          return { has_class: false };
        }),
      },
    });

    const { container } = render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );

    const card = container.querySelector('[data-skill="speaking"]') as HTMLElement;
    await waitFor(() => expect(card.querySelector('.home-speaking-session-link')).toBeTruthy());

    const sessionLink = card.querySelector('.home-speaking-session-link') as HTMLAnchorElement;
    expect(sessionLink.getAttribute('href')).toBe('/result?id=sess-done-1');
    expect(sessionLink.textContent).toBe('Xem kết quả bài vừa nói');
    expect(card.getAttribute('role')).toBeNull();
    expect(card.getAttribute('tabindex')).toBeNull();

    const ctaLink = card.querySelector('a.js-cta') as HTMLAnchorElement;
    expect(ctaLink).toBeTruthy();
    expect(ctaLink.getAttribute('href')).toBe('/speaking');
    expect(ctaLink.textContent).toBe('Luyện tiếp');

    fireEvent.click(sessionLink);
    expect(navigatedTo).toBe('');
    fireEvent.click(card.querySelector('h3')!);
    expect(navigatedTo).toBe('/speaking');
  });

  it('surfaces "Làm tiếp phiên dở" when Speaking last_session_status is in_progress', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/permissions') return { writing: true };
          if (path === '/api/student/home-summary') {
            return {
              student: { name: 'Minh' },
              totals: { speaking_sessions: 2, writing_essays: 0 },
              skills: {
                speaking: {
                  status: 'active',
                  last_band: 6.0,
                  sessions_count: 2,
                  last_session_id: 'sess-open-2',
                  last_session_status: 'in_progress',
                  last_session_url: '/practice/session?session_id=sess-open-2',
                  primary_cta: 'Luyện tiếp',
                  primary_cta_url: '/speaking',
                },
              },
            };
          }
          return { has_class: false };
        }),
      },
    });

    const { container } = render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );

    const card = container.querySelector('[data-skill="speaking"]') as HTMLElement;
    await waitFor(() => expect(card.querySelector('.home-speaking-session-link')).toBeTruthy());

    const resumeLink = card.querySelector('.home-speaking-session-link') as HTMLAnchorElement;
    expect(resumeLink.getAttribute('href')).toBe('/practice/session?session_id=sess-open-2');
    expect(resumeLink.textContent).toBe('Làm tiếp phiên dở');
  });

  it('shows "Thử lại" on #error-banner when home-summary fails and retries cleanly to populate cards', async () => {
    let failHomeSummary = true;
    const get = vi.fn(async (path: string) => {
      if (path === '/api/student/home-summary') {
        if (failHomeSummary) throw new Error('503 Service Unavailable');
        return {
          student: { name: 'Lan' },
          totals: { speaking_sessions: 3, writing_essays: 1 },
          skills: {
            speaking: {
              status: 'active',
              last_band: 7.0,
              sessions_count: 3,
              last_session_id: 'sess-recovered',
              last_session_status: 'completed',
              last_session_url: '/result?id=sess-recovered',
              primary_cta: 'Luyện tiếp',
              primary_cta_url: '/speaking',
            },
          },
        };
      }
      if (path === '/api/student/permissions') return { writing: true };
      return { has_class: false };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    const { container } = render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );

    const banner = document.getElementById('error-banner')!;
    await waitFor(() => expect(banner.classList.contains('hidden')).toBe(false));
    expect(banner.textContent).toContain('Không tải được trang chủ');
    expect(container.querySelector('#hero-sessions .value-num')?.textContent).toBe('—');

    const retryBtn = within(banner).getByRole('button', { name: 'Thử lại' });
    failHomeSummary = false;
    fireEvent.click(retryBtn);

    await waitFor(() => expect(container.querySelector('#hero-sessions .value-num')?.textContent).toBe('3'));
    expect(banner.classList.contains('hidden')).toBe(true);
    expect(container.querySelector('#greeting-name')?.textContent).toBe('Lan');
    expect(container.querySelector('[data-skill="speaking"] .home-speaking-session-link')?.getAttribute('href')).toBe('/result?id=sess-recovered');
  });
});
