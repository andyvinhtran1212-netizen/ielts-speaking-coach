// Item 418 (ADMIN-REPORTS-ACTIVITY-CONTEXT-LINKS-1, D-452): the Hoạt động tab of
// /admin/reports links to every page the V2 frame files under Báo cáo › Hoạt
// động, so none of them (Báo cáo chép chính tả first) loses its way in.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ADMIN_ROUTES } from '@/lib/admin-nav-registry.mjs';

const nav = vi.hoisted(() => ({ search: 'tab=hoat-dong&range=30', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/reports',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push }),
}));

// Pages the test marks "not live": liveAdminHref must return null for them.
const notLive = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/admin-reports-model.mjs', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/admin-reports-model.mjs')>();
  return { ...real, liveAdminHref: (href: string) => (notLive.has(href) ? null : real.liveAdminHref(href)) };
});

import { AdminReports } from '@/app/(authed-admin)/(reports)/admin/reports/admin-reports';

const overview = {
  students: { total: 40, active_7d: 12, active_30d: 25, by_cohort: [] },
  skills: {
    speaking: { sessions_total: 300, sessions_7d: 18, avg_band_7d: 6 },
    writing: { essays_total: 120, essays_7d: 9, feedback_pending: 3 },
    listening: { attempts_total: 80, attempts_7d: 0, content_count: 10, avg_score_7d: null, dictation_total: 5, dictation_7d: 1 },
    reading: { attempts_total: 60, attempts_7d: 4, avg_score_7d: 0.7 },
    vocab: { words_total: 1, due_review_today: 0 },
    grammar: { articles_viewed_7d: 0 },
  },
  errors: { undismissed: 0, last_24h: 0, last_7d: 0 },
  access_codes: { active: 1, by_type: { mass: 1, direct: 0, staff: 0 } },
  recent_activity: [], generated_at: '2026-11-23T03:00:00Z', partial_failures: [],
};

const NEW_LINKS: [string, string][] = [
  ['Báo cáo chép chính tả', '/admin/listening/dictation'],
  ['Thống kê Từ vựng', '/admin/vocab/stats'],
  ['Kết quả Quick-Check', '/admin/vocab/quiz-analytics'],
  ['Đo lường thí điểm Từ vựng', '/admin/vocab/pilot-metrics'],
  ['Thống kê sử dụng Grammar', '/admin/grammar/analytics'],
];

async function renderActivity() {
  render(<AdminReports />);
  await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
}

function detailHrefs() {
  const tabs = screen.getByRole('navigation', { name: 'Thẻ báo cáo' });
  return screen.getAllByRole('link')
    .filter((a) => !tabs.contains(a))
    .map((a) => a.getAttribute('href'))
    .filter((href): href is string => Boolean(href) && !href!.startsWith('/admin/reports'));
}

beforeEach(() => {
  notLive.clear();
  Object.assign(window, {
    api: { getWith: vi.fn(async (path: string) => {
      if (path === '/admin/overview') return overview;
      throw new Error(`unexpected ${path}`);
    }) },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('AdminReports · Hoạt động links (item 418)', () => {
  it('links each new page by its title with the right href', async () => {
    await renderActivity();
    for (const [label, href] of NEW_LINKS) {
      expect(screen.getByRole('link', { name: label }).getAttribute('href')).toBe(href);
    }
    // The three earlier links stay.
    expect(screen.getByRole('link', { name: 'Bài Listening' }).getAttribute('href')).toBe('/admin/listening/attempts');
  });

  it('covers every page the V2 frame files under Báo cáo › Hoạt động', async () => {
    await renderActivity();
    const filed = ADMIN_ROUTES
      .filter((r: { kind: string; group: string; item: string }) => r.kind === 'context' && r.group === 'reports' && r.item === 'activity')
      .map((r: { pattern: string }) => r.pattern);
    expect(filed.length).toBeGreaterThan(0);
    expect(new Set(detailHrefs())).toEqual(new Set(filed));
  });

  it('hides a link whose page is not live', async () => {
    notLive.add('/admin/listening/dictation');
    await renderActivity();
    expect(screen.queryByRole('link', { name: 'Báo cáo chép chính tả' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Thống kê Từ vựng' }).getAttribute('href')).toBe('/admin/vocab/stats');
    const main = document.body;
    expect(within(main).queryAllByRole('link').some((a) => a.getAttribute('href') === '/admin/listening/dictation')).toBe(false);
  });
});
