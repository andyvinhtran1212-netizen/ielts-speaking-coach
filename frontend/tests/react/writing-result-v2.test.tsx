import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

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
/** Extra GET replies by path (an `Error` rejects), for the reads the base `mount` does not model. */
let extra: Record<string, unknown> = {};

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
    if (path in extra) return extra[path] instanceof Error ? Promise.reject(extra[path]) : Promise.resolve(extra[path]);
    return Promise.resolve({});
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post: vi.fn() } });
  return render(node);
}

// The v2 parts load through next/dynamic: compiling them on a busy machine can outlast the 1 s of findByText.
beforeAll(async () => { await import('@/app/(authed-writing-result)/writing/result/writing-result-v2'); });

beforeEach(() => {
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  learnerV2.state = 'off';
  extra = {};
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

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

it.each([
  ['a Writing course only', { total: 10, skill_total: 10 }, 'Bạn còn 10 lượt chấm Writing.', false],
  ['credits of a Speaking course only', { total: 120, skill_total: 0 }, 'Bạn còn 0 lượt chấm Writing.', true],
  ['two separate courses', { total: 15, skill_total: 10 }, 'Bạn còn 10 lượt chấm Writing.', false],
  ['no per-skill count from the server', { total: 15 }, 'Bạn còn 15 lượt.', false],
])('SALES-CROSS-PR-LEFTOVERS-1: the retry line counts Writing credits: %s', async (_name, count, sentence, empty) => {
  learnerV2.state = 'on';
  mount(delivered({ review_mode: 'ai_instant', retry_eligible: true, retry_prompt_id: 'prompt-99' }),
    <WritingResultBehavior />, undefined, {}, { skill: 'writing', credits: { ...count, metering: 'metered' }, degraded: [] });
  expect(await screen.findByText(`Làm lại sẽ dùng 1 lượt chấm AI. ${sentence}`)).toBeTruthy();
  expect(Boolean(screen.queryByText('Bạn đã hết lượt chấm AI.'))).toBe(empty);
  expect(document.body.textContent).not.toContain('dùng chung');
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

// CREDITS-EMPTY-WIRE-ONLINE-1 (D-325): renew data and contact for the empty-credits notice.
const EMPTY_HUB = { skill: 'writing', credits: { total: 0, metering: 'metered' }, degraded: [] };
const SITE = { contact: { email: 'hello@averlearning.com', phone: null, zalo: null, reply_hours: '9:00 - 18:00' } };
function onlineCourse(over: Record<string, unknown> = {}) {
  return {
    kind: 'online', state: 'active', expires_at: '2099-01-01T00:00:00Z', features: ['writing', 'speaking'],
    can_renew: true, renew_order_code: null, ...over,
  };
}
function mountEmpty(credit_source: string | null, courses: unknown, site: unknown = SITE) {
  learnerV2.state = 'on';
  extra = { '/api/me/courses': courses, '/api/public/site-info': site };
  return mount(
    delivered({ review_mode: 'ai_instant', credit_source, retry_eligible: true, retry_prompt_id: 'prompt-99' }),
    <WritingResultBehavior />, undefined, {}, EMPTY_HUB,
  );
}
const ACCOUNT_LINK = { name: 'Xem khoá học và lượt AI' };

it('D-325: class source sends the learner to the teacher, whatever the course says, with no course read', async () => {
  mountEmpty('class', { items: [onlineCourse()] });
  expect(await screen.findByText(/Liên hệ giáo viên để được cấp thêm\./)).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng ký lại khoá/ })).toBeNull();
  expect(screen.queryByRole('link', ACCOUNT_LINK)).toBeNull();
  expect(calls.includes('/api/me/courses')).toBe(false);
  expect(calls.includes('/api/public/site-info')).toBe(false);
});

it('D-325: online source, one course that can renew: "Đăng ký lại khoá" opens its enroll page, as on /account (1195)', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  // Without a slug there is no enroll page to name: the course list.
  const noSlug = mountEmpty('online', { items: [onlineCourse()] });
  expect((await screen.findByRole('link', { name: 'Đăng ký lại khoá' })).getAttribute('href')).toBe('/courses');
  noSlug.unmount();

  const view = mountEmpty('online', { items: [onlineCourse({ product_slug: 'writing-65' })] });
  expect((await screen.findByRole('link', { name: 'Đăng ký lại khoá' })).getAttribute('href')).toBe('/courses/writing-65/enroll');
  expect(screen.queryByRole('link', ACCOUNT_LINK)).toBeNull();
  expect(screen.queryByText(/Liên hệ Aver/)).toBeNull();
  expect(calls.includes('/api/me/courses')).toBe(true);
  expect(calls.includes('/api/public/site-info')).toBe(true);
  view.unmount();

  // A course that sends its credit count names it on the button.
  mountEmpty('online', { items: [onlineCourse({ ai_credits: 20 })] });
  expect(await screen.findByRole('link', { name: 'Đăng ký lại khoá · kèm 20 lượt' })).toBeTruthy();
});

// COURSE-RENEW-PENDING-ORDER-1 (D-436): an open renewal order wins over
// can_renew; the notice links the order, never a second purchase.
it('D-436: online source with an open renewal order: "Xem đơn" to /enroll/{code}, no "Đăng ký lại khoá"', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  const view = mountEmpty('online', { items: [onlineCourse({ can_renew: false, renew_order_code: 'AVER-ABC234' })] });
  expect((await screen.findByRole('link', { name: 'Xem đơn' })).getAttribute('href')).toBe('/enroll/AVER-ABC234');
  expect(screen.getByText(/Đơn gia hạn của bạn đang được xử lý\./)).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng ký lại khoá/ })).toBeNull();
  expect(screen.queryByText(/Liên hệ Aver/)).toBeNull();
  view.unmount();

  // Even when the row still says can_renew, the order is the only action.
  mountEmpty('online', { items: [onlineCourse({ can_renew: true, renew_order_code: 'AVER-XYZ789' })] });
  expect((await screen.findByRole('link', { name: 'Xem đơn' })).getAttribute('href')).toBe('/enroll/AVER-XYZ789');
  expect(screen.queryByRole('link', { name: /Đăng ký lại khoá/ })).toBeNull();
});

it('D-436 HOLD: the one Writing course has just expired with an open order: "Xem đơn", no "Đăng ký lại"', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  const expired = { state: 'expired', expires_at: '2020-01-01T00:00:00Z', can_renew: false };
  const view = mountEmpty('online', { items: [onlineCourse({ ...expired, renew_order_code: 'AVER-EXP234' })] });
  expect((await screen.findByRole('link', { name: 'Xem đơn' })).getAttribute('href')).toBe('/enroll/AVER-EXP234');
  expect(screen.queryByRole('link', { name: /Đăng ký lại/ })).toBeNull();
  view.unmount();

  // Same, but the active row's expires_at has passed (state not yet flipped).
  const passed = mountEmpty('online', { items: [onlineCourse({ expires_at: '2020-01-01T00:00:00Z', can_renew: false, renew_order_code: 'AVER-PAS234' })] });
  expect((await screen.findByRole('link', { name: 'Xem đơn' })).getAttribute('href')).toBe('/enroll/AVER-PAS234');
  passed.unmount();

  // Two Writing courses with different orders: ambiguous, no order named, no purchase.
  mountEmpty('online', { items: [
    onlineCourse({ ...expired, renew_order_code: 'AVER-ONE234' }),
    onlineCourse({ ...expired, renew_order_code: 'AVER-TWO234' }),
  ] });
  expect(await screen.findByText('Bạn đã hết lượt chấm AI.')).toBeTruthy();
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(screen.queryByRole('link', { name: 'Xem đơn' })).toBeNull();
  expect(screen.queryByRole('link', { name: /Đăng ký lại/ })).toBeNull();
});

it('1246: nothing running and one expired Writing course: "Đăng ký lại khoá" to its enroll page', async () => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  const ended = { course_code: 'W65', product_slug: 'writing-65', state: 'expired', expires_at: '2020-01-01T00:00:00Z' };
  const view = mountEmpty('online', { items: [onlineCourse(ended)] });
  expect((await screen.findByRole('link', { name: 'Đăng ký lại khoá' })).getAttribute('href')).toBe('/courses/writing-65/enroll');
  expect(screen.queryByRole('link', ACCOUNT_LINK)).toBeNull();
  view.unmount();

  // Also in a class that is running: the generic line and the Account link.
  const inClass = mountEmpty('online', { items: [onlineCourse(ended), onlineCourse({ kind: 'class', course_code: 'C1', can_renew: false })] });
  expect(await screen.findByRole('link', ACCOUNT_LINK)).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng ký lại/ })).toBeNull();
  inClass.unmount();

  // Another online Writing course is running: that one decides.
  const running = mountEmpty('online', { items: [onlineCourse(ended), onlineCourse({ course_code: 'W70', product_slug: 'writing-70' })] });
  expect((await screen.findByRole('link', { name: 'Đăng ký lại khoá' })).getAttribute('href')).toBe('/courses/writing-70/enroll');
  running.unmount();

  // Commerce off: no dead button.
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '');
  mountEmpty('online', { items: [onlineCourse(ended)] });
  expect(await screen.findByRole('link', ACCOUNT_LINK)).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng ký lại/ })).toBeNull();
});

it('D-325: a renewable course while /courses is not live: no dead button, the generic line plus /account', async () => {
  mountEmpty('online', { items: [onlineCourse()] });
  expect((await screen.findByRole('link', ACCOUNT_LINK)).getAttribute('href')).toBe('/account');
  expect(screen.queryByRole('link', { name: /Đăng ký lại khoá/ })).toBeNull();
  expect(screen.queryByText(/Liên hệ Aver/)).toBeNull();
});

it('D-325: online source, one course that cannot renew: contact Aver with the site contact', async () => {
  mountEmpty('online', { items: [onlineCourse({ can_renew: false })] });
  expect(await screen.findByText(/Liên hệ Aver để được cấp thêm lượt\./)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'hello@averlearning.com' }).getAttribute('href')).toBe('mailto:hello@averlearning.com');
  expect(screen.queryByRole('link', { name: /Đăng ký lại khoá/ })).toBeNull();
  expect(screen.queryByRole('link', ACCOUNT_LINK)).toBeNull();
});

it('D-325: online source, cannot renew, site-info fails: the contact block falls back to /contact', async () => {
  mountEmpty('online', { items: [onlineCourse({ can_renew: false })] }, new Error('site-info failed'));
  expect(await screen.findByText(/Liên hệ Aver để được cấp thêm lượt\./)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Gửi lời nhắn qua trang Liên hệ' }).getAttribute('href')).toBe('/contact');
});

it.each([
  ['no online course with Writing', { items: [onlineCourse({ features: ['speaking'] }), onlineCourse({ state: 'expired' })] }],
  ['two online courses with Writing', { items: [onlineCourse(), onlineCourse({ can_renew: false })] }],
  ['/api/me/courses fails', new Error('courses failed')],
])('D-325: online source, %s: the generic line plus the /account link, page intact', async (_name, courses) => {
  mountEmpty('online', courses);
  expect((await screen.findByRole('link', ACCOUNT_LINK)).getAttribute('href')).toBe('/account');
  expect(screen.getByText('Bạn đã hết lượt chấm AI.')).toBeTruthy();
  expect(screen.getByText('Bài đang viết hoặc ghi âm được lưu nháp và không trừ lượt.')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng ký lại khoá/ })).toBeNull();
  expect(screen.queryByText(/Liên hệ Aver|Liên hệ giáo viên/)).toBeNull();
  // The rest of the sheet is still there.
  const next = screen.getByRole('region', { name: 'Làm gì tiếp' });
  expect(within(next).getByRole('link', { name: 'Viết lại bài này' })).toBeTruthy();
  expect(document.querySelector('#band-display')?.textContent).toBe('Band 6.5');
});

it.each([
  ['can_renew: false', false, false],
  ['can_renew: true (commerce on)', true, true],
])('D-325: no credit source on the essay (%s) stays generic with the /account link', async (_name, canRenew, commerceOn) => {
  if (commerceOn) vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  mountEmpty(null, { items: [onlineCourse({ can_renew: canRenew })] });
  expect((await screen.findByRole('link', ACCOUNT_LINK)).getAttribute('href')).toBe('/account');
  expect(screen.getByText('Bạn đã hết lượt chấm AI.')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng ký lại khoá/ })).toBeNull();
  expect(screen.queryByText(/Liên hệ Aver|Liên hệ giáo viên/)).toBeNull();
});

it('D-325: with credits left, neither the courses nor site-info is read', async () => {
  learnerV2.state = 'on';
  mount(delivered({ review_mode: 'ai_instant', credit_source: 'online', retry_eligible: true, retry_prompt_id: 'prompt-99' }),
    <WritingResultBehavior />, undefined, {}, { skill: 'writing', credits: { total: 4, metering: 'metered' }, degraded: [] });
  expect(await screen.findByText(/Bạn còn 4 lượt/)).toBeTruthy();
  expect(calls.includes('/api/me/courses')).toBe(false);
  expect(calls.includes('/api/public/site-info')).toBe(false);
});
