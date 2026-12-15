import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';

const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-1' }));
const learnerV2 = vi.hoisted(() => ({ state: 'off' as 'off' | 'on' | 'pending' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: learnerV2.state, accountId: 'learner-1' }),
}));

const FEEDBACK_JSON = {
  overallBandScore: 6.5,
  criteriaFeedback: {
    mainCriterion: { title: 'TR', explanation: '', feedback: '', bandScore: 7 },
    coherenceCohesion: { title: 'CC', explanation: '', feedback: '', bandScore: 6 },
    lexicalResource: { title: 'LR', explanation: '', feedback: '', bandScore: 6 },
    grammaticalRange: { title: 'GRA', explanation: '', feedback: '', bandScore: 5 },
  },
  mistakeAnalysis: [
    { original: 'He go', mistakeType: 'Subject-verb agreement', explanation: 'Sai', suggestion: 'He goes', criterion: 'Grammatical Range' },
    { original: 'make a research', mistakeType: 'Spelling slip', explanation: 'Sai', suggestion: 'do research', criterion: 'Lexical Resource' },
  ],
  keyTakeaways: { strengths: [], areasForImprovement: [] },
};

function delivered(essay: Record<string, unknown> = {}, feedback: Record<string, unknown> = {}) {
  return {
    essay: { id: 'essay-1', status: 'delivered', task_type: 'task2', prompt_text: 'Prompt', essay_text: 'He go to school and make a research daily.', created_at: '2026-10-30T00:00:00Z', ...essay },
    feedback: { overall_band_score: 6.5, band_source: 'ai', feedback_json: FEEDBACK_JSON, ...feedback },
    instructor_note: null,
  };
}

let calls: string[] = [];

function mount(
  body: unknown,
  node: JSX.Element,
  assignments: unknown = { has_class: false, assignments: [] },
  today: unknown = {},
  skillHub: unknown = null,
) {
  calls = [];
  const record = (path: string) => { calls.push(path); };
  const get = vi.fn((path: string) => {
    record(path);
    return Promise.resolve(path === '/api/writing/my-essays/essay-1' ? body : {});
  });
  const getWith = vi.fn((path: string) => {
    record(path);
    if (path === '/api/class/my-assignments') return assignments instanceof Error ? Promise.reject(assignments) : Promise.resolve(assignments);
    if (path === '/api/student/today') return today instanceof Error ? Promise.reject(today) : Promise.resolve(today);
    if (path === '/api/student/skill-hub?skill=writing') {
      return skillHub instanceof Error ? Promise.reject(skillHub) : Promise.resolve(skillHub ?? {});
    }
    return Promise.resolve({});
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post: vi.fn() } });
  return render(node);
}

beforeEach(() => {
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  learnerV2.state = 'off';
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('flag off: the legacy sheet keeps mapped fix learn links, with no frame, no anchor and no extra request', async () => {
  mount(delivered({ review_mode: 'ai_instant' }), <WritingResultBehavior />);
  await screen.findByRole('region', { name: /việc cần sửa trước/ });
  expect(screen.queryByText('Nguồn chấm')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Làm gì tiếp' })).toBeNull();
  const rows = document.querySelectorAll('.top-fixes__item');
  expect(within(rows[0] as HTMLElement).getByRole('link', { name: 'Học bài Hoà hợp chủ ngữ – động từ' }).getAttribute('href')).toBe('/grammar/error-clinic/subject-verb-agreement');
  expect(within(rows[1] as HTMLElement).queryByRole('link')).toBeNull();
  expect(document.getElementById('annotations')).toBeNull();
  expect(document.querySelector('.av2-root')).toBeNull();
  expect(calls.some((path) => path.includes('/api/class/my-assignments'))).toBe(false);
  expect(calls.some((path) => path.includes('/api/student/today'))).toBe(false);
});

it('flag pending: still the legacy sheet while preserving mapped fix learn links', async () => {
  learnerV2.state = 'pending';
  mount(delivered(), <WritingResultBehavior />);
  await screen.findByRole('region', { name: /việc cần sửa trước/ });
  expect(screen.queryByText('Nguồn chấm')).toBeNull();
  const rows = document.querySelectorAll('.top-fixes__item');
  expect(within(rows[0] as HTMLElement).getByRole('link', { name: 'Học bài Hoà hợp chủ ngữ – động từ' }).getAttribute('href')).toBe('/grammar/error-clinic/subject-verb-agreement');
  expect(within(rows[1] as HTMLElement).queryByRole('link')).toBeNull();
});

it('flag on, delivered: source line, learn link on a mapped fix only, next steps with the review exit', async () => {
  learnerV2.state = 'on';
  mount(delivered({ review_mode: 'ai_instant' }), <WritingResultBehavior />);
  expect(await screen.findByText('AI chấm, trả ngay')).toBeTruthy();
  expect(screen.getByText(/điểm ước lượng/)).toBeTruthy();
  const rows = document.querySelectorAll('.top-fixes__item');
  expect(within(rows[0] as HTMLElement).getByRole('link').getAttribute('href')).toBe('/grammar/error-clinic/subject-verb-agreement');
  expect(within(rows[1] as HTMLElement).queryByRole('link')).toBeNull();
  const next = await screen.findByRole('region', { name: 'Làm gì tiếp' });
  expect(within(next).getByRole('link', { name: 'Xem lại' }).getAttribute('href')).toBe('#annotations');
  expect(document.getElementById('annotations')).toBeTruthy();
  // No same-prompt route for Writing yet: no retry exit ("Viết lại bài này" / "Làm lại"), no credit line.
  expect(within(next).queryByRole('link', { name: /Làm lại|Viết lại bài này/ })).toBeNull();
  expect(screen.queryByText(/lượt chấm AI/)).toBeNull();
  // Fallback exit: the Writing hub.
  expect(within(next).getByRole('link', { name: 'Luyện tiếp' }).getAttribute('href')).toBe('/writing/dashboard');
});

it('flag on: "Bài tiếp" uses next_lesson from /api/student/today and falls back to "Luyện tiếp" cleanly on error or null', async () => {
  learnerV2.state = 'on';
  const view = mount(delivered({ review_mode: 'ai_instant' }), <WritingResultBehavior />, undefined, {
    state: 'learning',
    next_lesson: { title: 'Bài 4: Thân bài Task 2', href: '/course/lesson?id=l4' },
  });
  await waitFor(() => {
    const next = screen.getByRole('region', { name: 'Làm gì tiếp' });
    expect(within(next).getByRole('link', { name: 'Bài tiếp' }).getAttribute('href')).toBe('/course/lesson?id=l4');
    expect(within(next).getByText('Bài 4: Thân bài Task 2')).toBeTruthy();
  });
  view.unmount();

  mount(delivered({ review_mode: 'ai_instant' }), <WritingResultBehavior />, undefined, new Error('today failed'));
  const fallback = await screen.findByRole('region', { name: 'Làm gì tiếp' });
  expect(within(fallback).getByRole('link', { name: 'Luyện tiếp' }).getAttribute('href')).toBe('/writing/dashboard');
});

it('flag on: a missing review_mode claims no return path; the legacy band and tabs stay', async () => {
  learnerV2.state = 'on';
  mount(delivered(), <WritingResultBehavior />);
  expect(await screen.findByText('AI chấm')).toBeTruthy();
  expect(screen.queryByText(/trả ngay|giáo viên duyệt/)).toBeNull();
  expect(document.querySelector('#band-display')?.textContent).toBe('Band 6.5');
  expect(screen.getByRole('tab', { name: /Lỗi cần sửa/ })).toBeTruthy();
});

it('flag on: review_mode null (the class/admin flow) says the teacher reviews first, unlike a missing field', async () => {
  learnerV2.state = 'on';
  mount(delivered({ review_mode: null }), <WritingResultBehavior />);
  expect(await screen.findByText('AI chấm, giáo viên duyệt rồi trả')).toBeTruthy();
});

it.each([
  ['online', 'AI chấm, trả ngay · khoá online'],
  ['class', 'AI chấm, trả ngay · lớp'],
])('flag on: credit_source %s joins the source line', async (credit_source, line) => {
  learnerV2.state = 'on';
  mount(delivered({ review_mode: 'ai_instant', credit_source }), <WritingResultBehavior />);
  expect(await screen.findByText(line)).toBeTruthy();
});

it('flag on: a null credit_source adds no authority part', async () => {
  learnerV2.state = 'on';
  mount(delivered({ review_mode: 'ai_instant', credit_source: null }), <WritingResultBehavior />);
  expect(await screen.findByText('AI chấm, trả ngay')).toBeTruthy();
  expect(screen.queryByText(/khoá online|· lớp/)).toBeNull();
});

it('flag on: an unknown band source shows no source line', async () => {
  learnerV2.state = 'on';
  mount(delivered({ review_mode: 'ai_instant' }, { band_source: 'unknown' }), <WritingResultBehavior />);
  await screen.findByRole('region', { name: 'Làm gì tiếp' });
  expect(screen.queryByText('Nguồn chấm')).toBeNull();
});

it('flag on: "Luyện tiếp" is the Writing hub; an open assignment is not advertised without a destination that opens it', async () => {
  learnerV2.state = 'on';
  mount(delivered(), <WritingResultBehavior />, {
    has_class: true,
    assignments: [{
      item_id: 'item-1', state: 'assigned', submitted_at: null, passed_at: null,
      is_late: false, is_missing: false, writing_expected: null, review_state: 'not_submitted',
      assignment: { id: 'a1', title: 'Essay tuần 3', skill: 'writing', due_at: '2099-01-01T00:00:00Z' },
    }],
  });
  const next = await screen.findByRole('region', { name: 'Làm gì tiếp' });
  expect(within(next).getByRole('link', { name: 'Luyện tiếp' }).getAttribute('href')).toBe('/writing/dashboard');
  expect(within(next).getByText('Trang kỹ năng')).toBeTruthy();
  expect(screen.queryByText('Essay tuần 3')).toBeNull();
  expect(calls.some((path) => path.includes('/api/class/my-assignments'))).toBe(false);
});

it.each([
  ['graded', 'teacher_review', 'Giáo viên đang duyệt', 4],
  ['reviewed', null, 'Giáo viên đang duyệt', 4],
  ['grading', 'ai_instant', 'AI đang chấm', 3],
])('flag on, waiting (%s / %s): progress steps, no band or feedback', async (status, review_mode, current, count) => {
  learnerV2.state = 'on';
  const body = { essay: { id: 'essay-1', status, review_mode, task_type: 'task2', prompt_text: 'P', essay_text: 'E', created_at: '2026-10-30T00:00:00Z' }, feedback: null };
  mount(body, <WritingResultBehavior />);
  const list = await screen.findByRole('list', { name: 'Tiến trình bài viết' });
  const items = within(list).getAllByRole('listitem');
  expect(items).toHaveLength(count);
  expect(items.find((li) => li.getAttribute('aria-current') === 'step')?.textContent).toBe(current);
  expect(document.body.textContent).not.toMatch(/Band \d|Task Response|Lỗi cần sửa/);
});

it('flag off, waiting: the legacy card, unchanged', async () => {
  const body = { essay: { id: 'essay-1', status: 'graded', task_type: 'task2', prompt_text: 'P', essay_text: 'E', created_at: '2026-10-30T00:00:00Z' }, feedback: null };
  mount(body, <WritingResultBehavior />);
  expect((await screen.findByRole('heading', { name: 'Bài đang được duyệt' })).id).toBe('not-delivered-title');
  expect(screen.queryByRole('list', { name: 'Tiến trình bài viết' })).toBeNull();
});

it.each([
  ['delivered', 'feedback read failed (feedback: null)'],
  ['failed', 'grading failed'],
])('flag on, %s essay without a progress panel: the legacy status card with a way back (%s)', async (status) => {
  learnerV2.state = 'on';
  const body = { essay: { id: 'essay-1', status, review_mode: 'ai_instant', task_type: 'task2', prompt_text: 'P', essay_text: 'E', created_at: '2026-10-30T00:00:00Z' }, feedback: null };
  mount(body, <WritingResultBehavior />);
  expect((await screen.findByRole('heading', { name: 'Bài đang được duyệt' })).id).toBe('not-delivered-title');
  expect(screen.getByRole('link', { name: /Quay lại/ }).getAttribute('href')).toBe('/writing/dashboard');
  expect(screen.queryByRole('list', { name: 'Tiến trình bài viết' })).toBeNull();
});

it('HUB-CREDITS-METERING-1: skips /api/student/skill-hub when essay has no retryHref', async () => {
  learnerV2.state = 'on';
  mount(delivered({ review_mode: 'ai_instant', retry_eligible: false, retry_prompt_id: null }), <WritingResultBehavior />);
  const next = await screen.findByRole('region', { name: 'Làm gì tiếp' });
  expect(within(next).queryByRole('link', { name: /Viết lại bài này/ })).toBeNull();
  expect(calls.some((path) => path.includes('/api/student/skill-hub'))).toBe(false);
});

it('HUB-CREDITS-METERING-1: retry credit line and empty notice obey skill-hub metering/degraded/errors', async () => {
  learnerV2.state = 'on';
  const retryEssay = delivered({ review_mode: 'ai_instant', retry_eligible: true, retry_prompt_id: 'prompt-99' });

  // 1) metered & total = 0 -> empty warning + 0 count
  const v1 = mount(retryEssay, <WritingResultBehavior />, undefined, {}, {
    skill: 'writing',
    credits: { total: 0, metering: 'metered' },
    degraded: [],
  });
  expect(await screen.findByText('Bạn đã hết lượt chấm AI.')).toBeTruthy();
  expect(screen.getByText(/Làm lại sẽ dùng 1 lượt chấm AI\. Bạn còn 0 lượt/)).toBeTruthy();
  expect(calls.includes('/api/student/skill-hub?skill=writing')).toBe(true);
  v1.unmount();

  // 2) metered & total > 0 -> credit count line, no empty warning
  const v2 = mount(retryEssay, <WritingResultBehavior />, undefined, {}, {
    skill: 'writing',
    credits: { total: 4, metering: 'metered' },
    degraded: [],
  });
  expect(await screen.findByText(/Làm lại sẽ dùng 1 lượt chấm AI\. Bạn còn 4 lượt/)).toBeTruthy();
  expect(screen.queryByText('Bạn đã hết lượt chấm AI.')).toBeNull();
  v2.unmount();

  // 3) not_metered -> hides both count line and empty notice while keeping retry link
  for (const total of [0, 5]) {
    const v3 = mount(retryEssay, <WritingResultBehavior />, undefined, {}, {
      skill: 'writing',
      credits: { total, metering: 'not_metered' },
      degraded: [],
    });
    const next = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await waitFor(() => expect(calls.includes('/api/student/skill-hub?skill=writing')).toBe(true));
    expect(within(next).getByRole('link', { name: 'Viết lại bài này' }).getAttribute('href'))
      .toBe('/writing/dashboard?self_practice_prompt_id=prompt-99');
    expect(screen.queryByText(/lượt chấm AI|còn 0 lượt|Bạn đã hết lượt chấm AI/)).toBeNull();
    v3.unmount();
  }

  // 4) unknown / credits null / degraded:['credits'] / network error -> hides both
  for (const hubResp of [
    { skill: 'writing', credits: { total: 0, metering: 'unknown' }, degraded: [] },
    { skill: 'writing', credits: null, degraded: [] },
    { skill: 'writing', credits: { total: 0, metering: 'metered' }, degraded: ['credits'] },
    new Error('skill-hub failed'),
  ]) {
    const v4 = mount(retryEssay, <WritingResultBehavior />, undefined, {}, hubResp);
    await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await waitFor(() => expect(calls.includes('/api/student/skill-hub?skill=writing')).toBe(true));
    expect(screen.queryByText(/lượt chấm AI|còn 0 lượt|Bạn đã hết lượt chấm AI/)).toBeNull();
    v4.unmount();
  }
});

it('CREDIT-ERROR-COPY-1: passes essay.credit_source="class" to CreditsEmptyNotice', async () => {
  learnerV2.state = 'on';
  const classRetryEssay = delivered({
    review_mode: 'ai_instant',
    credit_source: 'class',
    retry_eligible: true,
    retry_prompt_id: 'prompt-99',
  });
  mount(classRetryEssay, <WritingResultBehavior />, undefined, {}, {
    skill: 'writing',
    credits: { total: 0, metering: 'metered' },
    degraded: [],
  });
  expect(await screen.findByText('Bạn đã hết lượt chấm AI.')).toBeTruthy();
  expect(screen.getByText(/Liên hệ giáo viên để được cấp thêm\./)).toBeTruthy();
  expect(screen.queryByText(/Đăng ký lại khoá/)).toBeNull();
});
