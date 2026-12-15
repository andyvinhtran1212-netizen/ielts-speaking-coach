import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingStats } from '@/app/(authed-speaking)/speaking/speaking-stats';

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const CACHE_KEY = `swr:dash:${USER_ID}`;

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: '550e8400-e29b-41d4-a716-446655440001' } }));
const runtime = vi.hoisted(() => ({
  initImpl: null as null | (() => Promise<any>),
}));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/app/(authed-speaking)/speaking/speaking-charts', () => ({
  destroyCharts: () => undefined,
  observeThemeFlip: () => () => undefined,
  renderCharts: () => undefined,
}));
vi.mock('@/lib/session-api', () => ({
  getSessionHistory: async () => ({ sessions: [], total: 0, total_pages: 1, page: 1 }),
}));

function seedDashboardCache() {
  window.sessionStorage.setItem(
    CACHE_KEY,
    JSON.stringify({
      at: Date.now(),
      data: {
        summary: {
          total_sessions: 14,
          avg_band_30d: 6.5,
          last_session_at: '2026-12-10T10:00:00Z',
          last_topic: 'Cities and urban life',
          current_streak: 4,
        },
        sessions: [{ id: 's1', overall_band: 6.5, status: 'completed' }],
      },
    }),
  );
}

beforeEach(() => {
  window.sessionStorage.clear();
  runtime.initImpl = async () => ({ summary: { total_sessions: 0 } });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/api/dashboard/init') return runtime.initImpl!();
        return {};
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('SPK-STATS-ERROR-STATE-1 (D-210): /speaking stats failure truth', () => {
  it('(a) keeps cached stats + charts visible and shows status notice when init rejects', async () => {
    seedDashboardCache();
    runtime.initImpl = async () => {
      throw new Error('network error');
    };

    const { container } = render(<><SpeakingShell /><SpeakingStats /></>);

    expect(document.querySelectorAll('#stats-error')).toHaveLength(1);
    const statGrid = container.querySelector('#tab-dashboard section.grid')!;
    const errEl = document.getElementById('stats-error')!;
    expect(statGrid.nextElementSibling).toBe(errEl);
    await waitFor(() => expect(errEl.classList.contains('hidden')).toBe(false));
    expect(errEl.getAttribute('role')).toBe('status');
    expect(errEl.textContent).toBe('Chưa cập nhật được số liệu mới. Đang hiện số liệu lần trước, tải lại trang để thử lại.');
    expect(document.getElementById('stat-total')?.textContent).toBe('14');
    expect(document.getElementById('dashboard-empty')?.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('charts-section')?.classList.contains('hidden')).toBe(false);
  });

  it('(b) shows "—" across all 4 cards (no skeleton, no "Chưa có"), hides empty+charts, and shows alert when init rejects without cache', async () => {
    runtime.initImpl = async () => {
      throw new Error('503');
    };

    const { container } = render(<><SpeakingShell /><SpeakingStats /></>);

    const errEl = document.getElementById('stats-error')!;
    await waitFor(() => expect(errEl.classList.contains('hidden')).toBe(false));
    expect(errEl.getAttribute('role')).toBe('alert');
    expect(errEl.textContent).toBe('Không tải được số liệu. Kiểm tra kết nối rồi tải lại trang.');
    for (const id of ['stat-band', 'stat-band-sub', 'stat-total', 'stat-last-date', 'stat-last-topic', 'stat-streak']) {
      expect(document.getElementById(id)?.textContent).toBe('—');
    }
    const statGrid = container.querySelector('#tab-dashboard section.grid')!;
    expect(statGrid.querySelectorAll('.skeleton')).toHaveLength(0);
    expect(statGrid.textContent).not.toContain('Chưa có');
    expect(document.getElementById('dashboard-empty')?.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('charts-section')?.classList.contains('hidden')).toBe(true);
  });

  it('(c) still shows newbie #dashboard-empty and hides #stats-error when summary has total_sessions: 0', async () => {
    runtime.initImpl = async () => ({ summary: { total_sessions: 0 } });

    render(<><SpeakingShell /><SpeakingStats /></>);

    const emptyEl = document.getElementById('dashboard-empty')!;
    await waitFor(() => expect(emptyEl.classList.contains('hidden')).toBe(false));
    expect(document.getElementById('stats-error')?.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('stat-total')?.textContent).toBe('0');
  });

  it('(d) treats {} (missing summary) identically to init error for both cached and uncached views', async () => {
    runtime.initImpl = async () => ({});

    // Uncached {}
    render(<><SpeakingShell /><SpeakingStats /></>);
    const errEl = document.getElementById('stats-error')!;
    await waitFor(() => expect(errEl.classList.contains('hidden')).toBe(false));
    expect(errEl.getAttribute('role')).toBe('alert');
    expect(document.getElementById('stat-total')?.textContent).toBe('—');
    expect(document.getElementById('dashboard-empty')?.classList.contains('hidden')).toBe(true);

    cleanup();
    // Cached {}
    seedDashboardCache();
    render(<><SpeakingShell /><SpeakingStats /></>);
    const errElCached = document.getElementById('stats-error')!;
    await waitFor(() => expect(errElCached.classList.contains('hidden')).toBe(false));
    expect(errElCached.getAttribute('role')).toBe('status');
    expect(document.getElementById('stat-total')?.textContent).toBe('14');
    expect(document.getElementById('dashboard-empty')?.classList.contains('hidden')).toBe(true);
  });

  it('(e) keeps #stats-error and #dashboard-empty hidden when init returns null (401) without cache', async () => {
    runtime.initImpl = async () => null;

    render(<><SpeakingShell /><SpeakingStats /></>);

    await waitFor(() => expect((window as any).api.get).toHaveBeenCalledWith('/api/dashboard/init'));
    await Promise.resolve();
    expect(document.getElementById('stats-error')?.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('dashboard-empty')?.classList.contains('hidden')).toBe(true);
  });

  it('(f) preserves cached numbers and keeps #stats-error hidden when init returns null (401) with cache', async () => {
    seedDashboardCache();
    runtime.initImpl = async () => null;

    render(<><SpeakingShell /><SpeakingStats /></>);

    await waitFor(() => expect((window as any).api.get).toHaveBeenCalledWith('/api/dashboard/init'));
    await Promise.resolve();
    expect(document.getElementById('stat-total')?.textContent).toBe('14');
    expect(document.getElementById('stats-error')?.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('dashboard-empty')?.classList.contains('hidden')).toBe(true);
  });
});
