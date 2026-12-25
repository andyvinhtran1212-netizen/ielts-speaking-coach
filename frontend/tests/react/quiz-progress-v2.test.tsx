// `/quiz/progress` v2: same numbers and same retry rules as the old page.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
const nav = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('@/components/learner/lazy-page', () => ({ lazyPage: () => () => <p>v2 page</p> }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const profile = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: () => profile.current,
  subscribeAuthMeProfile: () => () => {},
  sharedAuthMe: vi.fn(),
}));

import { QuizProgressSwitch } from '@/app/(authed-quiz-progress)/quiz/progress/quiz-progress-switch';
import { QuizProgressV2 } from '@/app/(authed-quiz-progress)/quiz/progress/quiz-progress-v2';

const PROGRESS = {
  totals: { sessions: 3, time_sec: 3900, words_mastered: 12, avg_accuracy: 0.804 },
  banks: [{ bank_id: 'b1', code: 'INTERNAL-1', title: 'Passive Voice', skill_area: 'grammar', words_count: 10, mastered: 4, in_progress: 2 }],
  // 18:30 UTC on 14 Dec is 15 Dec in Vietnam.
  recent_sessions: [{ code: 'INTERNAL-1', accuracy: 0.5, words_mastered: 2, duration_sec: 300, ended_at: '2026-12-14T18:30:00Z', ended_by: 'paused' }],
};
const mistake = (over = {}) => ({
  bank_id: 'b1', item_key: 'g-1', item_label: null, code: 'INTERNAL-1', title: 'Passive Voice', skill_area: 'grammar',
  retry_href: '/quiz?bank=b1', status: 'learning',
  questions: [{ qid: 'q1', prompt: 'The report ___ yesterday', your_answer: 'is written', correct_answer: 'was written', explain: 'Quá khứ', wrong_times: 2 }],
  ...over,
});

let getWith: ReturnType<typeof vi.fn>;
function serve(progress: unknown, mistakes: unknown) {
  getWith = vi.fn(async (path: string) => {
    const answer = path.includes('/mistakes') ? mistakes : progress;
    const value = typeof answer === 'function' ? answer() : answer;
    if (value instanceof Error) throw value;
    return value;
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
}
beforeEach(() => { nav.params = new URLSearchParams('skill_area=grammar'); profile.current = null; });
afterEach(() => { cleanup(); delete (window as any).api; });

it('shows the totals, banks and sessions of the chosen part, without internal codes', async () => {
  serve(PROGRESS, { items: [mistake()] });
  const { container } = render(<QuizProgressV2 />);
  const overview = await screen.findByRole('region', { name: 'Tổng quan' });
  ['1 giờ 5 phút', '12 câu', '80%'].forEach((t) => expect(within(overview).getByText(t)).toBeTruthy());
  const bar = within(overview).getByRole('progressbar', { name: 'Passive Voice' });
  expect([bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuemax')]).toEqual(['4', '10']);
  const sessions = screen.getByRole('region', { name: 'Phiên gần đây' });
  expect(sessions.textContent).toContain('15/12/2026');
  expect(sessions.textContent).toContain('Tạm dừng');
  expect(sessions.textContent).toContain('Chính xác 50% · Đã nắm 2');
  expect(container.textContent).not.toContain('INTERNAL-1');
  expect(getWith.mock.calls.map((c) => c[0])).toEqual(['/api/quiz/progress?skill_area=grammar', '/api/quiz/mistakes?skill_area=grammar']);
  expect(screen.getByRole('link', { name: 'Ngữ pháp', current: 'page' })).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
});

it('a mistake opens to the answer, and only verified banks can be redone', async () => {
  serve(PROGRESS, { items: [
    mistake({ item_key: 'g-0', item_label: 'Không mở lại', retry_href: 'https://evil.example/quiz?bank=1' }),
    mistake({ item_label: 'Bị động' }),
  ] });
  render(<QuizProgressV2 />);
  const block = await screen.findByRole('region', { name: 'Câu cần ôn' });
  const item = (await within(block).findByText('Bị động')).closest('details')!;
  fireEvent.click(item.querySelector('summary')!);
  expect(within(item).getByText('was written')).toBeTruthy();
  expect(item.textContent).toContain('sai 2 lần');
  expect(within(item).getByRole('link', { name: 'Làm bài này lại' }).getAttribute('href')).toBe('/quiz?bank=b1');
  expect(within(block).queryByText('Không mở lại')!.closest('details')!.querySelector('a')).toBeNull();
  expect(within(block).getByRole('link', { name: 'Luyện lại bài gần nhất' }).getAttribute('href')).toBe('/quiz?bank=b1');
});

it('a new learner sees two empty states with a way to practise', async () => {
  serve({ totals: {}, banks: [], recent_sessions: [] }, { items: [] });
  render(<QuizProgressV2 />);
  expect(await screen.findByText('Bạn chưa làm bộ nào.')).toBeTruthy();
  expect(await screen.findByText('Chưa có câu nào cần ôn.')).toBeTruthy();
  expect(screen.getAllByRole('link', { name: 'Chọn bài luyện Grammar' }).map((a) => a.getAttribute('href')))
    .toEqual(['/grammar/exercises', '/grammar/exercises']);
  expect(screen.getByText('Chưa có')).toBeTruthy();
});

it('a failed mistakes read retries alone and keeps the overview', async () => {
  let broken = true;
  serve(PROGRESS, () => (broken ? new Error('down') : { items: [mistake()] }));
  render(<QuizProgressV2 />);
  const block = await screen.findByRole('region', { name: 'Câu cần ôn' });
  const retry = await within(block).findByRole('button', { name: 'Thử lại' });
  expect(screen.getByText('80%')).toBeTruthy();
  broken = false;
  await act(async () => { fireEvent.click(retry); });
  expect(await within(block).findByText('Bạn trả lời:', { exact: false })).toBeTruthy();
  expect(getWith.mock.calls.filter((c) => !String(c[0]).includes('mistakes'))).toHaveLength(1);
});

it('a failed progress read offers a retry instead of zeros', async () => {
  serve(new Error('down'), { items: [] });
  render(<QuizProgressV2 />);
  expect(await screen.findByText('Chưa tải được tiến độ.')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Tổng quan' })).toBeNull();
});

it('the switch keeps the old page unless the account has v2', () => {
  const page = () => render(<QuizProgressSwitch><p>old page</p></QuizProgressSwitch>);
  page();
  expect(screen.getByText('old page')).toBeTruthy();
  cleanup();
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  page();
  expect(screen.getByText('v2 page')).toBeTruthy();
  expect(screen.queryByText('old page')).toBeNull();
});
