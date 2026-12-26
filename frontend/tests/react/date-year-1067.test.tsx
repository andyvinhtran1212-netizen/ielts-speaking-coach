// LEARNER-PRE-FLIP-SMALL-1 part B (item 1067): from 1 January a due or hand-in
// date of another year carries that year. "This year" and the printed time are
// Vietnam's, whatever the device says: this file runs on a New York clock.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const deviceZone = vi.hoisted(() => {
  const before = process.env.TZ;
  process.env.TZ = 'America/New_York';
  return before;
});
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: null } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search), usePathname: () => '/' }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLocationSearch: () => window.location.search,
  useLearnerV2: () => ({ state: 'off', accountId: 'learner-1' }),
}));

import CourseExercisesPage from '@/app/(authed)/course/exercises/page';
import { vnDateTime } from '@/app/(authed-my-class)/course/assigned/assigned-v2-model';
import { MyClassWorkspace } from '@/app/(authed-my-class)/course/assigned/my-class-workspace';

const OLD_YEAR = '2026-12-31T23:40:00+07:00';
const NEW_YEAR = '2027-01-01T00:10:00+07:00';
const LAST_NIGHT = '2026-12-31T23:30:00+07:00';
const FIRST_NIGHT = '2027-01-01T00:30:00+07:00';
const realNow = Date.now;
/** The clock starts at `iso` and keeps running: loaders with a deadline need it to move. */
const at = (iso: string) => {
  const shift = Date.parse(iso) - realNow();
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
};

beforeAll(() => { window.scrollTo = vi.fn() as never; });
beforeEach(() => {
  (window as any).showToast = vi.fn();
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } });
});
afterEach(() => { cleanup(); delete (window as any).api; delete (window as any).showToast; delete (window as any).getSupabase; });
afterAll(() => { if (deviceZone === undefined) delete process.env.TZ; else process.env.TZ = deviceZone; });

it('the device clock really is another zone', () => {
  expect(new Date(LAST_NIGHT).getHours()).toBe(11);
});

describe('Bài được giao, Buổi học: vnDateTime', () => {
  it.each([
    [LAST_NIGHT, OLD_YEAR, '23:30, 31/12'],
    [LAST_NIGHT, NEW_YEAR, '23:30, 31/12/2026'],
    [FIRST_NIGHT, OLD_YEAR, '00:30, 01/01/2027'],
    [FIRST_NIGHT, NEW_YEAR, '00:30, 01/01'],
    ['không phải ngày', NEW_YEAR, null],
    ['', NEW_YEAR, null],
    [null, NEW_YEAR, null],
  ])('%s seen at %s: %s', (value, now, copy) => {
    expect(vnDateTime(value, Date.parse(now))).toBe(copy);
    at(now);
    expect(vnDateTime(value)).toBe(copy);
  });
});

describe('Bài được giao, bản cũ', () => {
  const klass = { id: 'c1', name: 'Lớp 1', description: null, course: null };
  const row = (id: string, due: string | null, submitted: string | null) => ({
    item_id: id, state: submitted ? 'submitted' : 'assigned', submitted_at: submitted, passed_at: null, score: null,
    course_action: null, is_late: false, is_missing: false, writing_expected: null, review_state: null, band: null, result_path: null,
    assignment: { id: `a-${id}`, cohort_id: 'c1', cohort_name: 'Lớp 1', title: `Bài ${id}`, skill: 'reading', instructions: null, due_at: due, content_config: {} },
  });

  it.each([
    [OLD_YEAR, 'Hạn 23:30, 31/12', 'Hạn 00:30, 01/01/2027'],
    [NEW_YEAR, 'Hạn 23:30, 31/12/2026', 'Hạn 00:30, 01/01'],
  ])('seen at %s', async (now, last, first) => {
    at(now);
    const get = vi.fn(async () => ({
      has_class: true, class: klass, classes: [klass], lessons: [], degraded: [],
      assignments: [row('1', LAST_NIGHT, null), row('2', FIRST_NIGHT, null), row('3', null, LAST_NIGHT)],
      progress: { total: 3, submitted: 1, todo: 2, missing: 0, late: 0, on_time_pct: null },
    }));
    (window as any).api = { get, getWith: get };
    render(<MyClassWorkspace />);
    await screen.findAllByText('Bài 1');
    const page = document.body.textContent ?? '';
    for (const copy of [last, first]) expect(page).toContain(copy);
    if (last.endsWith('/12')) expect(page).not.toContain('31/12/2026');
    expect(page).toContain(`Đã nộp lúc ${last.slice(4)}`);
  });
});

describe('Bài tập khoá: hạn cạnh tên chặng', () => {
  it.each([
    [OLD_YEAR, FIRST_NIGHT, ' · hạn 00:30, 01/01/2027'],
    [NEW_YEAR, FIRST_NIGHT, ' · hạn 00:30, 01/01'],
    [NEW_YEAR, 'hỏng', ''],
    [NEW_YEAR, null, ''],
  ])('seen at %s, due %s: "%s"', async (now, due, copy) => {
    at(now);
    window.history.replaceState(null, '', '/course/exercises?bank=bank-1&class_item=item-1');
    const question = { qid: 'Q1', type: 'mcq', subtype: 'A1', skill: 'X', item_key: 'k1', prompt: 'Question 1?', options: ['one', 'two'], answer: 0, explain: '', points: 1 };
    (window as any).api = {
      get: vi.fn(async (path: string) => {
        if (path.includes('/course-resume')) return { session_id: null, answered: [], completed: [], item_id: 'item-1' };
        if (path.startsWith('/api/quiz/course/writing')) return { questions: [], submitted: false, item_id: 'item-1', draft: null };
        if (path.startsWith('/api/quiz/course/pronunciation')) return { exercise: null, latest_attempt: null };
        return { bank: { id: 'bank-1', title: 'Buổi 1' }, questions: [question], mastery: { item_id: 'item-1', due_at: due } };
      }),
      getWith: vi.fn(() => new Promise(() => {})),
      post: vi.fn(async () => ({ session_id: 's1' })), postWith: vi.fn(async () => ({ session_id: 's1' })), patch: vi.fn(async () => ({})),
    };
    render(<CourseExercisesPage />);
    await waitFor(() => expect(document.getElementById('cx-stage-label')?.textContent).toMatch(/^Chặng/));
    expect(document.getElementById('cx-stage-label')?.textContent).toBe(`Chặng 1/1${copy}`);
  });
});
