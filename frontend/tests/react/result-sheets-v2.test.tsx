// The three Speaking/mock result pages under learner_v2: same scores as the old
// page, no band where there is none, the printed TRF untouched.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sit-1&session_id=s1') }));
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

import { FullTestResultBehavior } from '@/app/(authed-full-test-result)/speaking/full-test/result/full-test-result-behavior';
import { FullTestResultPageV2 } from '@/app/(authed-full-test-result)/speaking/full-test/result/full-test-result-page-v2';
import { FullTestResultSwitch } from '@/app/(authed-full-test-result)/speaking/full-test/result/full-test-result-switch';
import { MockResultPageV2 } from '@/app/(authed-mock-result)/tests/mock/result/mock-result-page-v2';
import { MockResultSwitch } from '@/app/(authed-mock-result)/tests/mock/result/mock-result-switch';
import { SpeakingReportPageV2 } from '@/app/(authed-speaking-result)/tests/mock/speaking-report/speaking-report-page-v2';
import { SpeakingReportSwitch } from '@/app/(authed-speaking-result)/tests/mock/speaking-report/speaking-report-switch';

const SKILLS = ['listening', 'reading', 'writing', 'speaking'];
const MOCK = {
  final_bands: { listening: 6.5, reading: 6, writing: 6, speaking: 6, overall: 6 },
  overall_min_skills: 4, banded_skill_count: 4, sitting_skills: SKILLS, assigned_skills: SKILLS, is_assigned: true,
  released_at: '2026-12-16T03:00:00Z', listening_attempt_id: 'la', reading_attempt_id: 'ra',
  lr_skills: [{ skill: 'listening', state: 'scored', score: 29, max: 40 }, { skill: 'reading', state: 'scored', score: 25, max: 40 }],
  writing_tasks: [{ task: 'task1', state: 'delivered', essay_id: 'e1' }, { task: 'task2', state: 'delivered', essay_id: 'e2' }],
  examiner_comment_vi: 'Bài làm chắc tay.',
  per_skill_notes: { writing: 'Chú ý mạo từ.', speaking: { intro: 'Tốt lắm', bands: { fc: 6.5, lr: 6, gra: null, p: '' }, sections: [{ title: 'Nối ý', advice: 'Luyện từ nối', body: 'Còn ngắt quãng' }] } },
};
const FULL_TEST = {
  result_status: 'ready', results_ready: true, chain_verified: true, started_at: '2026-12-15T02:00:00Z',
  overall_band: 6.3, band_fc: 6.5, band_lr: 6, band_gra: 6, band_p: null,
  parts: [1, 2, 3].map((part) => ({ part, session_id: `s${part}`, topic: `Chủ đề ${part}`, status: 'completed', questions_count: 3, band_avg: part === 3 ? null : 6 })),
  top_strengths: ['Nói rõ'], top_improvements: [], top_grammar_issues: ['Thì quá khứ'],
};

let answers: Record<string, unknown>;
let calls: string[];
beforeEach(() => {
  calls = [];
  answers = {
    '/api/mock-exams/sittings/sit-1/result': MOCK,
    '/api/mock-exams/my-sittings': { sittings: [{ sitting_id: 'sit-1', title: 'Đề thi thử số 2' }] },
    '/api/student/today': {},
    '/sessions/s1/full-test-summary': FULL_TEST,
  };
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(async (path: string) => {
    calls.push(path);
    const value = answers[path];
    if (value instanceof Error) throw value;
    return value ?? {};
  }) } });
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'learner-1' } } } }) },
  }) });
  profile.current = null;
  localStorage.clear();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const main = () => within(screen.getByRole('main'));
const row = (key: string) => screen.getByRole('main').querySelector(`[data-skill="${key}"], [data-criterion="${key}"]`) as HTMLElement;

it('mock result: four bands, the Overall, correct counts and every detailed sheet', async () => {
  render(<MockResultPageV2 />);
  expect((await screen.findByTestId('overall')).textContent).toBe('6.0');
  expect(row('listening').textContent).toContain('6.5');
  expect(row('listening').textContent).toContain('Đúng 29 trên 40 câu');
  expect(within(row('listening')).getByRole('link').getAttribute('href')).toBe('/listening/review?attempt_id=la&from=mock&sitting=sit-1');
  expect(within(row('writing')).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/writing/result?id=e1', '/writing/result?id=e2']);
  expect(within(row('speaking')).getByRole('link').getAttribute('href')).toBe('/tests/mock/speaking-report?sitting=sit-1');
  expect(main().getByText('Bài làm chắc tay.')).toBeTruthy();
  expect(main().getByText('Chú ý mạo từ.')).toBeTruthy();
  expect(await main().findByText(/Đề thi thử số 2/)).toBeTruthy();
  expect(main().getByRole('link', { name: 'Luyện Reading →' }).getAttribute('href')).toBe('/reading?hub=1');
  expect(calls).toEqual(['/api/mock-exams/sittings/sit-1/result', '/api/mock-exams/my-sittings']);
});

it('mock result: the band is read right after the skill name, before the count and the links', async () => {
  render(<MockResultPageV2 />);
  await screen.findByTestId('overall');
  expect(row('listening').textContent).toMatch(/^ListeningBand 6\.5Đúng 29 trên 40 câu/);
});

it.each([
  ['2026-12-15T20:00:00Z', 'Công bố lúc 03:00 16/12/2026'],
  ['not a date', ''],
])('mock result: released %s reads "%s", Vietnam time on any device', async (released_at, line) => {
  vi.stubEnv('TZ', 'America/New_York');
  answers['/api/mock-exams/sittings/sit-1/result'] = { ...MOCK, released_at };
  render(<MockResultPageV2 />);
  await screen.findByTestId('overall');
  await main().findByText(/Đề thi thử số 2/);
  if (line) expect(main().getByText(`Đề thi thử số 2 · ${line}`)).toBeTruthy();
  else expect(main().queryByText(/Công bố lúc/)).toBeNull();
  vi.unstubAllEnvs();
});

it('mock result: the paper copy is the old TRF with the same numbers', async () => {
  const print = vi.fn();
  vi.stubGlobal('print', print);
  render(<MockResultPageV2 />);
  const paper = await screen.findByTestId('print-sheet');
  expect(paper.querySelector('.trf-ring')?.textContent).toBe('6.0Overall');
  expect([...paper.querySelectorAll('.trf-sk__val')].map((n) => n.textContent)).toEqual(['6.5', '6.0', '6.0', '6.0']);
  fireEvent.click(main().getByRole('button', { name: 'In / Lưu PDF' }));
  expect(print).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

it('mock result: a skill without a band gets its reason, no number and no Overall', async () => {
  answers['/api/mock-exams/sittings/sit-1/result'] = {
    ...MOCK, final_bands: { reading: 6, writing: 6, speaking: 6, overall: 6 }, banded_skill_count: 3,
    lr_skills: [{ skill: 'listening', state: 'no_answers' }], retest_flags: { listening: true },
    writing_tasks: [{ task: 'task1', state: 'too_short', word_count: 40, min_words: 150 }],
  };
  render(<MockResultPageV2 />);
  const gaps = await screen.findByRole('region', { name: 'Phần chưa có điểm hoặc nhận xét' });
  expect(gaps.textContent).toContain('Listening: Không có đáp án');
  expect(gaps.textContent).toContain('Writing Task 1: Bài không đạt yêu cầu');
  expect(row('listening')).toBeNull();
  expect(screen.queryByTestId('overall')).toBeNull();
  expect(main().getByText(/Giám khảo yêu cầu thi lại: Listening/)).toBeTruthy();
  // The Listening sheet is still reachable.
  expect(main().getByRole('link', { name: 'Chữa bài Listening' })).toBeTruthy();
});

it('mock result: waiting for the examiner, and a failed read that can be retried', async () => {
  const path = '/api/mock-exams/sittings/sit-1/result';
  answers[path] = Object.assign(new Error('Forbidden'), { status: 403 });
  const view = render(<MockResultPageV2 />);
  expect(await screen.findByRole('heading', { level: 1, name: 'Đang chờ giám khảo duyệt' })).toBeTruthy();
  view.unmount();
  answers[path] = new Error('down');
  render(<MockResultPageV2 />);
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  answers[path] = MOCK;
  await act(async () => { fireEvent.click(retry); });
  expect((await screen.findByTestId('overall')).textContent).toBe('6.0');
});

it('speaking report: only the criteria the teacher scored', async () => {
  render(<SpeakingReportPageV2 />);
  expect(await screen.findByText('Tốt lắm')).toBeTruthy();
  expect(row('fc').textContent).toContain('6.5');
  expect(row('lr').textContent).toContain('6.0');
  expect(row('gra')).toBeNull();
  expect(row('p')).toBeNull();
  expect(screen.getByText('Luyện từ nối')).toBeTruthy();
  expect(screen.getByText('Còn ngắt quãng')).toBeTruthy();
  await waitFor(() => expect(screen.getByRole('link', { name: 'Luyện tiếp' }).getAttribute('href')).toBe('/speaking'));
  expect(screen.getByRole('link', { name: 'Kết quả thi thử' }).getAttribute('href')).toBe('/tests/mock/result?sitting=sit-1');
});

it('speaking report: a sitting without the note says so and offers no retry', async () => {
  answers['/api/mock-exams/sittings/sit-1/result'] = { ...MOCK, per_skill_notes: {} };
  render(<SpeakingReportPageV2 />);
  expect(await screen.findByText('Lượt thi này không có nhận xét Speaking.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('full test: the saved bands, and words where a band is missing', async () => {
  render(<FullTestResultPageV2 />);
  expect((await screen.findByTestId('overall')).textContent).toBe('6.3');
  expect(row('fc').textContent).toContain('6.5');
  expect(row('p').textContent).toContain('Chưa có band');
  const parts = screen.getByRole('region', { name: 'Kết quả từng phần' });
  expect(within(parts).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/result?id=s1', '/result?id=s2', '/result?id=s3']);
  expect(parts.querySelector('[data-part="3"]')?.textContent).toContain('Chưa có band');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Kết quả Thi thử Speaking 3 Part (AI chấm)');
  expect(screen.getByRole('button', { name: 'Tải 3 PDF' })).toBeTruthy();
});

it.each([
  ['sealed', 'Kết quả chưa được công bố'],
  ['failed', 'Một phần chấm điểm chưa hoàn tất'],
  ['pending', 'Kết quả đang được tổng hợp'],
])('full test %s: says why and shows no band', async (result_status, title) => {
  answers['/sessions/s1/full-test-summary'] = { ...FULL_TEST, result_status, results_ready: false };
  render(<FullTestResultPageV2 />);
  expect(await screen.findByRole('heading', { level: 2, name: title })).toBeTruthy();
  expect(screen.queryByTestId('overall')).toBeNull();
  expect(screen.getByRole('main').textContent).not.toContain('6.3');
});

it.each([
  ['mock result', MockResultSwitch], ['speaking report', SpeakingReportSwitch], ['full test', FullTestResultSwitch],
])('%s: the old page stays unless the account has v2', (_name, Switch) => {
  const view = render(<Switch><p>old page</p></Switch>);
  expect(screen.getByText('old page')).toBeTruthy();
  view.unmount();
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  render(<Switch><p>old page</p></Switch>);
  expect(screen.getByText('v2 page')).toBeTruthy();
  expect(screen.queryByText('old page')).toBeNull();
});

// Item 1039: a Full Test stores the topics of Part 1 joined by "|||".
it.each([['new page', FullTestResultPageV2], ['current page', FullTestResultBehavior]])('the three-Part result shows topic names, never the stored separator: %s', async (_name, Page) => {
  const topics = ['Hometown|||Hometown|||Custom questions', ' ||| ', ''];
  answers['/sessions/s1/full-test-summary'] = { ...FULL_TEST, parts: FULL_TEST.parts.map((part, index) => ({ ...part, topic: topics[index] })) };
  const { container } = render(<Page />);
  await waitFor(() => expect(container.textContent).toContain('Hometown · Câu hỏi tự soạn'));
  expect(container.textContent).not.toContain('|||');
  expect(container.textContent!.match(/Chưa có chủ đề/g)).toHaveLength(2);
});
