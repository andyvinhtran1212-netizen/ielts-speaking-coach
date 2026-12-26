// LIS-TESTS-ATTEMPTS-DEGRADED-1 (mục 441, D-502): when GET /api/listening/tests says the learner's attempt history
// could not be read (`attempts_lookup_failed`), the four Listening lists say so once, hide "Chưa làm", scores and
// review links, and use a neutral entry label that still goes through the runner. With the flag false they render
// exactly as before.
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningMiniTestBehavior } from '@/app/(authed-listening)/listening/mini-test/listening-mini-test-behavior';
import { ListeningPracticeBehavior } from '@/app/(authed-listening)/listening/practice/listening-practice-behavior';
import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { ListeningTestsBehavior } from '@/app/(authed-listening)/listening/tests/listening-tests-behavior';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-441' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

const NOTICE = 'Chưa tải được lịch sử làm bài của bạn, điểm và dấu đã làm tạm ẩn. Tải lại trang để thử lại.';

// What the backend sends when the history read failed: every user_* field reset.
const unknownHistory = { user_best_score: null, user_attempt_count: 0, user_submitted_attempt_count: 0,
  user_has_resumable_attempt: false, user_latest_attempt_id: null };
// A learner with one scored, reviewable attempt (normal path).
const doneHistory = { user_best_score: 30, max_score: 40, score_mode: 'scored', user_attempt_count: 1,
  user_submitted_attempt_count: 1, user_has_resumable_attempt: false, user_latest_attempt_id: 'att-1' };
const freshHistory = { ...unknownHistory };

type Screen = {
  name: string;
  Component: ComponentType;
  path: string;
  item: Record<string, unknown>;
  title: string;
  entryHref: RegExp;
  newLabel: string | null;
};

const SCREENS: Screen[] = [
  { name: 'Full test', Component: ListeningTestsBehavior, path: '/listening/tests',
    item: { id: 'full-1', test_id: 'FT-1', title: 'Cambridge 18 Test 1' }, title: 'Cambridge 18 Test 1',
    entryHref: /full-1/, newLabel: 'Bắt đầu test' },
  { name: 'Mini test', Component: ListeningMiniTestBehavior, path: '/listening/mini-test',
    item: { id: 'mini-1', test_id: 'MN-1', title: 'Mini Section 1' }, title: 'Mini Section 1',
    entryHref: /mini-1/, newLabel: 'Bắt đầu' },
  { name: 'Skills', Component: ListeningSkillsBehavior, path: '/listening/skills',
    item: { id: 'dr-1', test_id: 'DR-1', title: 'Form L1', drill_type: 'form', level: 'L1', task: 'T1' },
    title: 'Form L1', entryHref: /dr-1/, newLabel: 'Bắt đầu' },
  { name: 'Practice', Component: ListeningPracticeBehavior, path: '/listening/practice',
    item: { id: 'pr-1', test_id: 'PR-1', title: 'Trap drill 1', trap: 'Số' }, title: 'Trap drill 1',
    entryHref: /\/listening\/practice-run\?id=pr-1/, newLabel: 'Bắt đầu' },
];

function install(items: Record<string, unknown>[], attemptsLookupFailed: boolean | undefined) {
  const getWith = vi.fn(async (url: string) => {
    if (url === '/api/listening/overview') return { practice_groups: { trap: items.length, section: 0, curated: 0 } };
    const payload: Record<string, unknown> = { items, total: items.length, limit: 100, offset: 0 };
    if (attemptsLookupFailed !== undefined) payload.attempts_lookup_failed = attemptsLookupFailed;
    return payload;
  });
  Object.assign(window, { api: { getWith, postWith: vi.fn(), patchWith: vi.fn() } });
  return getWith;
}

async function card(title: string): Promise<HTMLElement> {
  const heading = await screen.findByText(title);
  return heading.closest('article') as HTMLElement;
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe.each(SCREENS)('$name list and attempts_lookup_failed', ({ Component, path, item, title, entryHref, newLabel }) => {
  beforeEach(() => window.history.replaceState(null, '', path));

  it('flag true: one status line, no "Chưa làm", no score, no review link, neutral entry through the runner', async () => {
    install([{ ...item, ...unknownHistory }], true);
    render(<Component />);
    const article = await card(title);

    const notice = screen.getByText(NOTICE);
    expect(notice.getAttribute('role')).toBe('status');
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    expect(screen.queryByText(/Chưa làm|chưa làm|Chưa bắt đầu/)).toBeNull();
    expect(within(article).queryByText(/Xem chữa bài/)).toBeNull();
    expect(within(article).queryByText(/Tốt nhất|Điểm tốt nhất/)).toBeNull();

    const entry = within(article).getByRole('link', { name: /Vào bài/ });
    expect(entry.getAttribute('href')).toMatch(entryHref);
    expect(within(article).queryByRole('link', { name: /Bắt đầu|Làm lại/ })).toBeNull();
  });

  it('flag false: renders as before (no notice, "new" copy for a fresh item)', async () => {
    install([{ ...item, ...freshHistory }], false);
    render(<Component />);
    const article = await card(title);

    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(within(article).getByRole('link', { name: new RegExp(`^${newLabel}`) })).toBeTruthy();
    expect(within(article).queryByRole('link', { name: /Vào bài/ })).toBeNull();
  });

  it('flag absent (older backend): behaves like false', async () => {
    install([{ ...item, ...freshHistory }], undefined);
    render(<Component />);
    await card(title);
    expect(screen.queryByText(NOTICE)).toBeNull();
  });
});

describe.each(SCREENS.filter((entry) => entry.name !== 'Practice'))('$name list keeps real history when the flag is false', ({ Component, path, item, title }) => {
  beforeEach(() => window.history.replaceState(null, '', path));

  it('a submitted attempt still reads as done ("Làm lại", no neutral label, no notice)', async () => {
    install([{ ...item, ...doneHistory }], false);
    render(<Component />);
    const article = await card(title);
    expect(within(article).getByRole('link', { name: /^Làm lại/ })).toBeTruthy();
    expect(within(article).queryByRole('link', { name: /Vào bài/ })).toBeNull();
    expect(screen.queryByText(NOTICE)).toBeNull();
  });
});

// Owner HOLD on #3556: page 1 answers with history, page 2 says the lookup failed. Nothing from page 1's history
// may show under the notice (attempt count, resume hint, score, review link); entries stay reachable via "Vào bài".
describe.each(SCREENS)('$name list with a failed second page', ({ Component, path, item, title, entryHref }) => {
  beforeEach(() => window.history.replaceState(null, '', path));

  it('drops the history page 1 returned and keeps a neutral entry', async () => {
    const withHistory = { ...item, ...doneHistory, user_attempt_count: 2, user_has_resumable_attempt: true,
      self_check_count: 3, score_mode: 'mixed' };
    const filler = Array.from({ length: 99 }, (_, index) => ({
      ...item, id: `${String(item.id)}-fill-${index}`, title: `Filler ${index}`, ...unknownHistory,
    }));
    const pageOne = [withHistory, ...filler];
    const pageTwo = [{ ...item, id: `${String(item.id)}-p2`, title: 'Second page item', ...unknownHistory }];
    const getWith = vi.fn(async (url: string) => {
      if (url === '/api/listening/overview') return { practice_groups: { trap: 101, section: 0, curated: 0 } };
      if (/offset=0\b/.test(url)) return { items: pageOne, total: 101, limit: 100, offset: 0, attempts_lookup_failed: false };
      return { items: pageTwo, total: 101, limit: 100, offset: 100, attempts_lookup_failed: true };
    });
    Object.assign(window, { api: { getWith, postWith: vi.fn(), patchWith: vi.fn() } });

    render(<Component />);
    const article = await card(title);

    expect(getWith.mock.calls.some(([url]) => /offset=100\b/.test(String(url)))).toBe(true);
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
    expect(screen.queryByText(/Làm tiếp|Đang làm dở|bài làm dở/)).toBeNull();
    expect(screen.queryByText(/lượt làm|Đã làm:|đã mở|Đã có lượt làm/)).toBeNull();
    expect(screen.queryByText(/Tốt nhất|Điểm tốt nhất|tự đối chiếu/)).toBeNull();
    expect(screen.queryByRole('link', { name: /Xem chữa bài/ })).toBeNull();
    expect(screen.queryByText(/Chưa làm|chưa làm|Chưa bắt đầu|Đã hoàn thành/)).toBeNull();

    const entry = within(article).getByRole('link', { name: /Vào bài/ });
    expect(entry.getAttribute('href')).toMatch(entryHref);
  });
});
