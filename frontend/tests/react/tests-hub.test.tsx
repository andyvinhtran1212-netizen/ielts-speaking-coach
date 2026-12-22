// LEARNERCORE-0063 T16: the Thi thử hub (`/tests`, FR-080…FR-084, FR-086).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/tests' }));
vi.mock('next/dynamic', () => ({ default: () => () => <p>v2 page</p> }));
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

import { TestsHubV2 } from '@/app/(authed-full-test)/tests/tests-hub-v2';
import { assignedFacts, normalizeTests, resultText, safeHref } from '@/app/(authed-full-test)/tests/tests-hub-v2-model';
import { TestsTreeSwitch } from '@/app/(authed-full-test)/tests/tests-tree-switch';

type Body = Record<string, unknown>;
const exam = (over: Body = {}): Body => ({
  exam_id: 'e1', title: 'Thi thử tháng 12', mode: null, state: 'open', opens_at: null, closes_at: null,
  skills: ['listening', 'reading', 'writing', 'speaking'], total_minutes: 165, has_sitting_in_progress: false,
  href: '/mock-exam?code=MK1', ...over,
});
const result = (over: Body = {}): Body => ({
  kind: 'reading_full', id: 'r1', title: 'Academic Test 4', submitted_at: '2026-12-20T18:30:00Z', state: null,
  band: 6.5, correct: null, total: null, pending_skills: null, overall: null,
  href: '/reading/review?attempt_id=r1', ...over,
});
const body = (over: Body = {}): Body => ({
  assigned_exams: [], results: [], results_next_cursor: null, credits: null, degraded: [], ...over,
});

let getWith: ReturnType<typeof vi.fn>;
function serve(tests: unknown, sittings: unknown = { sittings: [] }) {
  getWith = vi.fn(async (path: string) => {
    const answer = path.startsWith('/api/mock-exams/my-sittings') ? sittings : tests;
    const value = typeof answer === 'function' ? answer(path) : answer;
    if (value instanceof Error) throw value;
    return value;
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post: vi.fn(async () => ({})) } });
}
const width = (px: number) => Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: px });
const region = (name: string) => screen.findByRole('region', { name });

beforeEach(() => { width(1280); profile.current = null; window.history.replaceState(null, '', '/tests'); });
afterEach(() => { cleanup(); delete (window as any).api; });

it('a learner with nothing assigned gets the self-chosen tests, an empty result line and no mock block', async () => {
  serve(body());
  render(<TestsHubV2 />);
  expect(await screen.findByText('Bạn chưa nộp bài thi nào.')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Mock test được giao' })).toBeNull();
  const self = await region('Đề tự chọn');
  expect(within(self).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
    '/listening/tests', '/reading/test', '/speaking?view=all&tab=fulltest', '/listening/mini-test', '/reading/mini-test',
  ]);
  expect(self.textContent).not.toMatch(/lượt chấm AI|Không đủ lượt/);
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  expect(getWith.mock.calls.map((c) => c[0]).sort()).toEqual(['/api/mock-exams/my-sittings', '/api/student/tests']);
});

it('each assigned exam says its state in words and only open or released ones have a button', async () => {
  serve(body({ assigned_exams: [
    exam(),
    exam({ exam_id: 'e2', title: 'Kỳ hai', state: 'upcoming' }),
    exam({ exam_id: 'e3', title: 'Kỳ ba', state: 'submitted', href: '/mock/result?sitting=s3' }),
    exam({ exam_id: 'e4', title: 'Kỳ bốn', state: 'released', href: '/mock/result?sitting=s4' }),
    exam({ exam_id: 'e5', title: 'Kỳ năm', state: 'closed_missed' }),
  ] }));
  render(<TestsHubV2 />);
  const rows = within(await region('Mock test được giao')).getAllByRole('listitem');
  expect(rows.map((r) => within(r).queryByRole('link')?.getAttribute('href') ?? null)).toEqual([
    '/mock-exam?code=MK1', null, null, '/tests/mock/result?sitting=s4', null,
  ]);
  ['Đang mở', 'Sắp diễn ra', 'Đã thi, chờ kết quả', 'Đã có kết quả', 'Đã đóng, bạn chưa thi']
    .forEach((label, i) => expect(within(rows[i]).getByText(label)).toBeTruthy());
});

it('a retake exam is labelled beside its name, an ordinary one is not', async () => {
  serve(body({ assigned_exams: [
    exam({ is_retake: true, skills: ['writing'] }),
    exam({ exam_id: 'e2', title: 'Kỳ hai' }),
  ] }));
  render(<TestsHubV2 />);
  const rows = within(await region('Mock test được giao')).getAllByRole('listitem');
  expect(within(rows[0]).getByText('Bài thi lại').parentElement?.textContent).toBe('Thi thử tháng 12 Bài thi lại');
  expect(within(rows[0]).getByText('Gồm: Writing')).toBeTruthy();
  expect(within(rows[1]).queryByText('Bài thi lại')).toBeNull();
});

it('says how long results take only while waiting, and only with a number from the server', async () => {
  const wait = /Thường có kết quả/;
  serve(body({ assigned_exams: [
    exam({ state: 'submitted', result_wait_days: 3 }),
    exam({ exam_id: 'e2', title: 'Kỳ hai', state: 'submitted', result_wait_days: null }),
    exam({ exam_id: 'e3', title: 'Kỳ ba', state: 'submitted' }),
    exam({ exam_id: 'e4', title: 'Kỳ bốn', state: 'open', result_wait_days: 3 }),
    exam({ exam_id: 'e5', title: 'Kỳ năm', state: 'released', result_wait_days: 3 }),
  ] }));
  render(<TestsHubV2 />);
  const rows = within(await region('Mock test được giao')).getAllByRole('listitem');
  expect(rows.map((row) => within(row).queryByText(wait)?.textContent ?? null)).toEqual([
    'Thường có kết quả sau khoảng 3 ngày kể từ ngày thi.', null, null, null, null,
  ]);
});

it('a started sitting comes first, reopens on a phone, and holds back the other exams', async () => {
  width(390);
  serve(body({ assigned_exams: [
    exam({ has_sitting_in_progress: true, href: '/mock-exam?sitting=s1' }),
    exam({ exam_id: 'e2', title: 'Kỳ hai', href: '/mock-exam?code=MK2' }),
  ] }));
  render(<TestsHubV2 />);
  const unfinished = await region('Bài thi chưa xong');
  expect(within(unfinished).getByRole('link', { name: 'Làm tiếp' }).getAttribute('href')).toBe('/mock-exam?sitting=s1');
  const second = within(await region('Mock test được giao')).getAllByRole('listitem')[1];
  expect(within(second).queryByRole('link')).toBeNull();
  expect(within(second).getByText('Hoàn thành bài thi đang dở trước')).toBeTruthy();
});

it('a Speaking part still owed keeps its way in', async () => {
  serve(body(), { sittings: [
    { sitting_id: 's7', title: 'Kỳ có Speaking', status: 'speaking_pending', can_start_speaking: true },
    { sitting_id: 's8', title: 'Kỳ đang chấm', status: 'under_review' },
  ] });
  render(<TestsHubV2 />);
  const unfinished = await region('Bài thi chưa xong');
  expect(within(unfinished).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/mock-exam?sitting=s7']);
  expect(unfinished.textContent).not.toContain('Kỳ đang chấm');
});

it('a phone has no way into a full test or a new exam, mini tests stay open', async () => {
  width(390);
  serve(body({ assigned_exams: [exam()] }));
  render(<TestsHubV2 />);
  const assigned = await region('Mock test được giao');
  expect(within(assigned).queryByRole('link', { name: /Vào thi/ })).toBeNull();
  const self = await region('Đề tự chọn');
  expect(within(self).queryByRole('link', { name: /full test/ })).toBeNull();
  expect(within(self).getAllByRole('link', { name: /mini test/ })).toHaveLength(2);
  expect(self.textContent).toContain('Cần màn hình rộng từ 768px');
});

it.each([
  [0, 'Bạn đã hết lượt chấm AI.'],
  [2, 'Full test Speaking cần 3 lượt, bạn còn 2.'],
])('with %i credits the Speaking row explains instead of opening', async (total, line) => {
  serve(body({ credits: { total } }));
  render(<TestsHubV2 />);
  fireEvent.click(await screen.findByRole('button', { name: 'Xem cách thêm lượt' }));
  expect(screen.getByText(line as string, { exact: false })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Chọn đề full test Speaking' })).toBeNull();
  expect(screen.getByRole('link', { name: 'Chọn đề full test Reading' })).toBeTruthy();
});

it('loads the next page of results after the first, without repeating a row', async () => {
  serve((path: string) => (path.includes('cursor=')
    ? body({ results: [result(), result({ id: 'r2', title: 'Bài cũ hơn' })] })
    : body({ results: [result()], results_next_cursor: 'c+1' })));
  render(<TestsHubV2 />);
  fireEvent.click(await screen.findByRole('button', { name: /Xem thêm/ }));
  expect(await screen.findByText('Bài cũ hơn')).toBeTruthy();
  expect(getWith.mock.calls.at(-1)?.[0]).toBe('/api/student/tests?cursor=c%2B1');
  expect(screen.getAllByText('Academic Test 4')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: /Xem thêm/ })).toBeNull();
});

it('a failed next page keeps the rows and offers a retry', async () => {
  serve((path: string) => (path.includes('cursor=') ? new Error('x') : body({ results: [result()], results_next_cursor: 'c' })));
  render(<TestsHubV2 />);
  fireEvent.click(await screen.findByRole('button', { name: /Xem thêm/ }));
  expect(await screen.findByText('Chưa tải được thêm kết quả.')).toBeTruthy();
  expect(screen.getByText('Academic Test 4')).toBeTruthy();
});

it('a broken part fails alone and never reads as "nothing here"', async () => {
  serve(body({ degraded: ['assigned_exams'], results: [result()] }));
  render(<TestsHubV2 />);
  expect(await screen.findByText('Chưa tải được mock test được giao.')).toBeTruthy();
  expect(screen.getByText('Band 6.5')).toBeTruthy();
});

it('a failed read keeps the self-chosen tests and recovers with "Thử lại"', async () => {
  let broken = true;
  serve(() => (broken ? new Error('down') : body({ results: [result()] })));
  render(<TestsHubV2 />);
  const results = await region('Kết quả');
  const retry = await within(results).findByRole('button', { name: 'Thử lại' });
  expect(screen.queryByText('Bạn chưa nộp bài thi nào.')).toBeNull();
  expect(screen.getByRole('link', { name: 'Chọn đề mini test Reading' })).toBeTruthy();
  broken = false;
  await act(async () => { fireEvent.click(retry); });
  expect(await screen.findByText('Band 6.5')).toBeTruthy();
});

it('result words never show a score the server withheld', () => {
  const read = (over: Body) => resultText(normalizeTests(body({ results: [result({ band: null, ...over })] }))!.results[0]);
  expect(read({ kind: 'mock', state: 'reviewing', overall: 7 })).toBe('Đang chờ công bố');
  expect(read({ kind: 'mock', state: 'released', overall: 6 })).toBe('Overall 6.0');
  expect(read({ kind: 'mock', state: 'released', pending_skills: ['writing'] })).toBe('Còn chờ chấm Writing');
  expect(read({ kind: 'listening_mini', correct: 8, total: 10 })).toBe('Đúng 8 trên 10 câu');
  expect(read({ kind: 'listening_mini', correct: 0, total: 0 })).toBe('Đã nộp, không quy ra band');
  expect(read({ kind: 'speaking_full' })).toBe('Đang chấm');
});

it('exam facts use Vietnam time and leave out what the server did not say', () => {
  const read = (over: Body) => assignedFacts(normalizeTests(body({ assigned_exams: [exam(over)] }))!.assigned[0]);
  expect(read({})).toEqual([]);
  expect(read({ mode: 'self_paced', skills: ['listening', 'reading'], opens_at: '2026-12-21T18:00:00Z', closes_at: '2026-12-25T16:59:00Z', total_minutes: 90 })).toEqual([
    'Bắt đầu lúc nào cũng được trong thời gian mở · Gồm: Listening, Reading',
    'Mở lúc 01:00 ngày 22/12/2026, đóng lúc 23:59 ngày 25/12/2026',
    'Làm liền một mạch khoảng 90 phút. Đã bắt đầu thì không dừng giữa các phần.',
  ]);
  expect(read({ mode: 'self_paced', total_minutes: null })).toHaveLength(1);
});

it('only links to pages that exist on this site', () => {
  expect(safeHref('/full-test-result?session_id=a')).toBe('/speaking/full-test/result?session_id=a');
  expect(safeHref('//evil.example/x')).toBeNull();
  expect(safeHref('https://evil.example')).toBeNull();
  expect(safeHref('/khong-co-trang')).toBeNull();
});

it('the old page stays for flag off, an unknown profile and ?view=all', async () => {
  const page = () => render(<TestsTreeSwitch><p>old page</p></TestsTreeSwitch>);
  page();
  expect(screen.getByText('old page')).toBeTruthy();
  cleanup();
  profile.current = { id: 'learner-1', learner_v2_enabled: false };
  page();
  expect(screen.getByText('old page')).toBeTruthy();
  cleanup();
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  page();
  await waitFor(() => expect(screen.getByText('v2 page')).toBeTruthy());
  expect(screen.queryByText('old page')).toBeNull();
  cleanup();
  window.history.replaceState(null, '', '/tests?view=all');
  page();
  expect(screen.getByText('old page')).toBeTruthy();
});
