import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeBehavior } from '@/app/(authed-home)/home/home-behavior';
import { HomeTreeSwitch } from '@/app/(authed-home)/home/home-tree-switch';
import { HomeShell } from '@/app/(authed-home)/home/page-shell';

const authState = vi.hoisted(() => ({
  status: 'signed-in',
  user: { id: 'learner-s032-a' } as { id: string } | null,
}));
const profileState = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string | null) => (id && profileState.current?.id === id ? profileState.current : null),
  subscribeAuthMeProfile: () => () => {},
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/dynamic', () => ({
  default: () => function MockTodayV2({ accountId }: { accountId: string }) {
    return <p>TodayV2 for {accountId}</p>;
  },
}));

let navigatedTo = '';

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-s032-a' };
  profileState.current = { id: 'learner-s032-a', learner_v2_enabled: false };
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

describe('K-D52-S032: /home v1 quick links, Speaking last session CTA, error retry, and account switch', () => {
  it('exposes /progress and v1 /speaking shortcuts when learner_v2 is off or unknown, and upgrades to /practice only when learner_v2 is enabled', () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { get: vi.fn(async () => ({ has_class: false })) },
    });

    // Flag unknown (profile null): stays on /speaking, never links to /practice redirect.
    profileState.current = null;
    const view = render(<><HomeShell /><HomeBehavior /></>);
    expect(screen.getByRole('link', { name: /Tiến độ học tập/ }).getAttribute('href')).toBe('/progress');
    const unknownLink = screen.getByRole('link', { name: /Luyện Speaking/ });
    expect(unknownLink.getAttribute('href')).toBe('/speaking');
    expect(screen.queryByRole('link', { name: /Trung tâm luyện tập/ })).toBeNull();
    view.unmount();

    // Flag explicitly false: stays on /speaking.
    profileState.current = { id: 'learner-s032-a', learner_v2_enabled: false };
    const offView = render(<><HomeShell /><HomeBehavior /></>);
    expect(screen.getByRole('link', { name: /Luyện Speaking/ }).getAttribute('href')).toBe('/speaking');
    expect(screen.queryByRole('link', { name: /Trung tâm luyện tập/ })).toBeNull();
    offView.unmount();

    // Flag explicitly true on v1 component: upgrades to /practice.
    profileState.current = { id: 'learner-s032-a', learner_v2_enabled: true };
    render(<><HomeShell /><HomeBehavior /></>);
    expect(screen.getByRole('link', { name: /Trung tâm luyện tập/ }).getAttribute('href')).toBe('/practice');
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

  it('surfaces /speaking/full-test/result?session_id=<p1> on Home Speaking card when backend provides full-test target (K-D52-S016 + S032)', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path === '/api/student/permissions') return { writing: true };
          if (path === '/api/student/home-summary') {
            return {
              student: { name: 'Linh' },
              totals: { speaking_sessions: 3, writing_essays: 0 },
              skills: {
                speaking: {
                  status: 'active',
                  last_band: 7.0,
                  sessions_count: 3,
                  last_session_id: 'ft-p1-home',
                  last_session_status: 'completed',
                  last_session_url: '/speaking/full-test/result?session_id=ft-p1-home',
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
    expect(sessionLink.getAttribute('href')).toBe('/speaking/full-test/result?session_id=ft-p1-home');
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

  it('remounts and clears account A data synchronously on A->B switch while B is pending and when B errors', async () => {
    let rejectHomeB!: (err: Error) => void;
    const get = vi.fn((path: string) => {
      if (path === '/api/student/permissions') return Promise.resolve({ writing: true });
      if (path === '/api/student/home-summary') {
        if (authState.user?.id === 'learner-s032-a') {
          return Promise.resolve({
            student: { name: 'Tài khoản A' },
            totals: { speaking_sessions: 9, writing_essays: 4 },
            skills: {
              speaking: {
                status: 'active',
                last_band: 7.5,
                sessions_count: 9,
                last_session_id: 'sess-private-a',
                last_session_status: 'completed',
                last_session_url: '/result?id=sess-private-a',
                primary_cta: 'Luyện tiếp',
                primary_cta_url: '/speaking',
              },
            },
          });
        }
        return new Promise((_, reject) => { rejectHomeB = reject; });
      }
      return Promise.resolve({ has_class: false });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    const tree = (
      <HomeTreeSwitch>
        <HomeShell />
        <HomeBehavior />
      </HomeTreeSwitch>
    );
    const view = render(tree);

    await waitFor(() => expect(document.getElementById('greeting-name')?.textContent).toBe('Tài khoản A'));
    expect(document.querySelector('#hero-sessions .value-num')?.textContent).toBe('9');
    expect(document.querySelector('[data-skill="speaking"] .home-speaking-session-link')?.getAttribute('href')).toBe('/result?id=sess-private-a');

    // Switch to account B while B's home-summary is STILL pending:
    authState.user = { id: 'learner-s032-b' };
    profileState.current = { id: 'learner-s032-b', learner_v2_enabled: false };
    act(() => {
      view.rerender(
        <HomeTreeSwitch>
          <HomeShell />
          <HomeBehavior />
        </HomeTreeSwitch>,
      );
    });

    await waitFor(() => expect(typeof rejectHomeB).toBe('function'));
    expect(document.getElementById('greeting-name')?.textContent).toBe('…');
    expect(document.querySelector('#hero-sessions .value-num')?.textContent).toBe('…');
    expect(document.querySelector('[data-skill="speaking"] .home-speaking-session-link')).toBeNull();
    expect(document.body.innerHTML).not.toContain('Tài khoản A');
    expect(document.body.innerHTML).not.toContain('sess-private-a');

    // When account B's fetch fails, error banner shows and A's data never leaks back.
    await act(async () => {
      rejectHomeB(new Error('500 Server Error'));
    });

    const banner = document.getElementById('error-banner')!;
    await waitFor(() => expect(banner.classList.contains('hidden')).toBe(false));
    expect(within(banner).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(document.getElementById('greeting-name')?.textContent).toBe('bạn');
    expect(document.querySelector('#hero-sessions .value-num')?.textContent).toBe('—');
    expect(document.querySelector('[data-skill="speaking"] .home-speaking-session-link')).toBeNull();
    expect(document.body.innerHTML).not.toContain('Tài khoản A');
    expect(document.body.innerHTML).not.toContain('sess-private-a');
  });

  it('keeps DOM mounted across initial auth hydration (null -> u01) and remounts synchronously on u01 -> u02 or sign-out (K-HOTFIX-HOME-REMOUNT)', () => {
    authState.status = 'initial-loading';
    authState.user = null;
    profileState.current = null;

    const view = render(
      <HomeTreeSwitch>
        <div data-testid="home-chrome-sentinel">chrome</div>
      </HomeTreeSwitch>,
    );
    const initialNode = screen.getByTestId('home-chrome-sentinel');

    // First hydration: initial-loading (null) -> signed-in (u01) MUST keep same DOM instance
    authState.status = 'signed-in';
    authState.user = { id: 'u01' };
    profileState.current = { id: 'u01', learner_v2_enabled: false };
    act(() => {
      view.rerender(
        <HomeTreeSwitch>
          <div data-testid="home-chrome-sentinel">chrome</div>
        </HomeTreeSwitch>,
      );
    });
    const afterHydrate = screen.getByTestId('home-chrome-sentinel');
    expect(afterHydrate).toBe(initialNode);
    expect(initialNode.isConnected).toBe(true);

    // Account switch: u01 -> u02 MUST remount synchronously
    authState.user = { id: 'u02' };
    profileState.current = { id: 'u02', learner_v2_enabled: false };
    act(() => {
      view.rerender(
        <HomeTreeSwitch>
          <div data-testid="home-chrome-sentinel">chrome</div>
        </HomeTreeSwitch>,
      );
    });
    const afterSwitch = screen.getByTestId('home-chrome-sentinel');
    expect(afterSwitch).not.toBe(initialNode);
    expect(initialNode.isConnected).toBe(false);

    // Sign-out: u02 -> signed-out (null) MUST remount synchronously
    authState.status = 'signed-out';
    authState.user = null;
    profileState.current = null;
    act(() => {
      view.rerender(
        <HomeTreeSwitch>
          <div data-testid="home-chrome-sentinel">chrome</div>
        </HomeTreeSwitch>,
      );
    });
    const afterSignOut = screen.getByTestId('home-chrome-sentinel');
    expect(afterSignOut).not.toBe(afterSwitch);
    expect(afterSwitch.isConnected).toBe(false);

    // Sign-in after signed-out -> u01, then re-entering initial-loading (bfcache/probe) MUST remount synchronously
    authState.status = 'signed-in';
    authState.user = { id: 'u01' };
    act(() => {
      view.rerender(
        <HomeTreeSwitch>
          <div data-testid="home-chrome-sentinel">chrome</div>
        </HomeTreeSwitch>,
      );
    });
    const signedInAgain = screen.getByTestId('home-chrome-sentinel');

    authState.status = 'initial-loading';
    authState.user = null;
    act(() => {
      view.rerender(
        <HomeTreeSwitch>
          <div data-testid="home-chrome-sentinel">chrome</div>
        </HomeTreeSwitch>,
      );
    });
    const afterReenterLoading = screen.getByTestId('home-chrome-sentinel');
    expect(afterReenterLoading).not.toBe(signedInAgain);
    expect(signedInAgain.isConnected).toBe(false);

    authState.status = 'signed-in';
    authState.user = { id: 'u02' };
    act(() => {
      view.rerender(
        <HomeTreeSwitch>
          <div data-testid="home-chrome-sentinel">chrome</div>
        </HomeTreeSwitch>,
      );
    });
    const afterAdoptU02 = screen.getByTestId('home-chrome-sentinel');
    expect(afterAdoptU02).toBe(afterReenterLoading);
  });

  it('keeps initial hydration mount under StrictMode and clears across initial-loading -> signed-out -> u03 (L-2)', () => {
    authState.status = 'initial-loading';
    authState.user = null;
    profileState.current = null;

    const view = render(
      <StrictMode>
        <HomeTreeSwitch>
          <div data-testid="strict-sentinel">chrome</div>
        </HomeTreeSwitch>
      </StrictMode>,
    );
    const first = screen.getByTestId('strict-sentinel');

    // initial-loading -> signed-out -> u03 stays clean without stale data
    authState.status = 'signed-out';
    act(() => {
      view.rerender(
        <StrictMode>
          <HomeTreeSwitch>
            <div data-testid="strict-sentinel">chrome</div>
          </HomeTreeSwitch>
        </StrictMode>,
      );
    });
    authState.status = 'signed-in';
    authState.user = { id: 'u03' };
    act(() => {
      view.rerender(
        <StrictMode>
          <HomeTreeSwitch>
            <div data-testid="strict-sentinel">chrome</div>
          </HomeTreeSwitch>
        </StrictMode>,
      );
    });
    const hydrated = screen.getByTestId('strict-sentinel');
    expect(hydrated).toBe(first);
    expect(first.isConnected).toBe(true);

    // u03 -> u04 under StrictMode remounts synchronously
    authState.user = { id: 'u04' };
    act(() => {
      view.rerender(
        <StrictMode>
          <HomeTreeSwitch>
            <div data-testid="strict-sentinel">chrome</div>
          </HomeTreeSwitch>
        </StrictMode>,
      );
    });
    expect(screen.getByTestId('strict-sentinel')).not.toBe(hydrated);
    expect(hydrated.isConnected).toBe(false);
  });
});
