// UIBASE-0056 lane B5 (item 487): the v2 bodies of the Listening programme
// lists, the lesson page and the drills by question type.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import { SkillProgramV2, type SkillProgramV2Props } from '@/components/learner/skill-program/skill-program-v2';

const LESSONS = [
  { id: 'l1', title: 'Đặt phòng', instructions: 'Nghe cuộc gọi đặt phòng.', sequence_num: 1, form_count: 2, completed_form_count: 2, independent_completed_form_count: 1 },
  { id: 'l2', title: 'Hỏi đường', instructions: '', outcomes: ['Nghe chỉ dẫn'], sequence_num: 2, form_count: 3, completed_form_count: 1 },
  { id: 'l3', title: 'Mua vé', sequence_num: 3, form_count: 1, completed_form_count: 0 },
];
const drill = (id: string, type: string, over = {}) => ({ id, test_id: id, title: `IELTS — ${id}`, drill_type: type, level: 'L1', task: 'T1', ...over });

let replies: Record<string, unknown>;
let reads: string[];

beforeEach(() => {
  auth.user = { id: 'learner-1', email: 'a@example.test' };
  reads = [];
  replies = {
    '/api/listening/programmes/general-listening-practice/lessons': { items: LESSONS },
    '/api/listening/programmes/ielts-listening-practice/lessons': { items: LESSONS },
    '/api/listening/overview': { tests: { practice: 4, drill: 9, mini: 0, full: 8 }, programmes: [{ id: 'ielts-80-days-listening' }] },
    '/api/listening/lessons/l1': {
      programme_id: 'general-listening-practice', title: 'Đặt phòng', instructions: 'Nghe cuộc gọi đặt phòng.', outcomes: ['Nghe ngày và giờ'],
      forms: [
        { id: 'f1', title: 'Gọi khách sạn', purpose: 'practice', replay_policy: 'allowed', item_count: 10, duration_seconds: 200, checked_item_count: 8, self_review_item_count: 2, status: 'completed', attempt_id: 'a1' },
        { id: 'f2', title: 'Đổi ngày', purpose: 'checkpoint', replay_policy: 'once', item_count: 5, status: 'in_progress', attempt_id: 'a2' },
        { id: 'f3', title: 'Huỷ phòng', purpose: 'transfer', status: 'new' },
      ],
    },
    '/api/listening/tests': {
      items: [
        drill('Form 1', 'form', { user_attempt_count: 2, user_submitted_attempt_count: 2, user_best_score: 7, user_latest_attempt_id: 'a9' }),
        drill('Form 2', 'form', { user_attempt_count: 1, user_has_resumable_attempt: true }),
        drill('Map 1', 'map'),
      ],
    },
  };
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        reads.push(path);
        const value = replies[path.split('?')[0]];
        if (value instanceof Error) throw value;
        return value ?? {};
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

function open(url: string, props: SkillProgramV2Props) {
  window.history.replaceState(null, '', url);
  return render(<SkillProgramV2 {...props} />);
}
const apiReads = () => reads.filter((path) => path.startsWith('/api/listening/'));
const failure = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

const PAGES: { url: string; props: SkillProgramV2Props; title: string; reads: number; key: string }[] = [
  { url: '/listening/general', props: { kind: 'listening-general' }, title: 'Listening tổng quát', reads: 1, key: '/api/listening/programmes/general-listening-practice/lessons' },
  { url: '/listening/ielts', props: { kind: 'listening-ielts' }, title: 'IELTS Listening Practice', reads: 2, key: '/api/listening/programmes/ielts-listening-practice/lessons' },
  { url: '/listening/general/l1', props: { kind: 'listening-lesson', lessonId: 'l1', origin: 'general' }, title: 'Đặt phòng', reads: 1, key: '/api/listening/lessons/l1' },
  { url: '/listening/ielts/l1', props: { kind: 'listening-lesson', lessonId: 'l1', origin: 'ielts' }, title: 'Đặt phòng', reads: 1, key: '/api/listening/lessons/l1' },
  { url: '/listening/lessons/l1', props: { kind: 'listening-lesson', lessonId: 'l1', origin: 'lessons' }, title: 'Đặt phòng', reads: 1, key: '/api/listening/lessons/l1' },
  { url: '/listening/skills', props: { kind: 'listening-skills' }, title: 'Luyện theo dạng câu hỏi', reads: 1, key: '/api/listening/tests' },
];

it.each(PAGES)('$url: one h1, one main, no old markup, the same requests as the old page', async ({ url, props, title, reads: count }) => {
  const { container } = open(url, props);
  await screen.findByRole('table');
  expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual([title]);
  expect(container.querySelectorAll('main')).toHaveLength(1);
  expect(container.querySelector('aver-chrome, .shell, link[rel="stylesheet"]')).toBeNull();
  expect(screen.getByRole('link', { name: 'Giao diện cũ' }).getAttribute('href')).toBe(`${url}?view=all`);
  expect(apiReads()).toHaveLength(count);
});

it.each(PAGES)('$url: a failed read says so and "Thử lại" reads again in place', async ({ url, props, key }) => {
  const good = replies[key];
  replies[key] = failure(503);
  open(url, props);
  expect((await screen.findByRole('alert')).textContent).toMatch(/Chưa tải được/);
  replies[key] = good;
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByRole('table')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

describe('programme lessons', () => {
  it('shows progress in words, filters on the URL and keeps the filter in the lesson link', async () => {
    open('/listening/general?filter=in_progress', { kind: 'listening-general' });
    const table = await screen.findByRole('table', { name: 'Danh sách bài học' });
    expect(screen.getByText('1 bài học')).toBeTruthy();
    const link = within(table).getByRole('link', { name: 'Hỏi đường' });
    expect(link.getAttribute('href')).toBe('/listening/general/l2?from=general&filter=in_progress');
    expect(within(table).getByText('1 trên 3 bài nghe')).toBeTruthy();
    expect(within(table).getByText(/Nghe chỉ dẫn/)).toBeTruthy();
    expect(table.textContent).not.toContain('%');

    fireEvent.click(screen.getByRole('button', { name: 'Đã hoàn thành' }));
    expect(window.location.search).toBe('?filter=completed');
  });

  it('a state with no lesson offers a way back to all of them', async () => {
    replies['/api/listening/programmes/general-listening-practice/lessons'] = { items: LESSONS.slice(0, 1) };
    open('/listening/general?filter=new', { kind: 'listening-general' });
    expect(await screen.findByRole('heading', { name: 'Không có bài học nào ở trạng thái này.' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }));
    expect(window.location.search).toBe('');
  });

  it('IELTS: the 80-day programme and the modes that have papers', async () => {
    open('/listening/ielts', { kind: 'listening-ielts' });
    const modes = await screen.findByRole('region', { name: 'Cách luyện khác' });
    await within(modes).findByText('Chương trình 80 ngày');
    expect(within(modes).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      '/listening/ielts/80-days', '/listening/practice', '/listening/skills', '/listening/tests',
    ]);
    expect(within(modes).getByText(/9 bài/)).toBeTruthy();
  });

  it('IELTS: unknown counts keep the modes open, say so and do not offer the 80 days as if it were there', async () => {
    replies['/api/listening/overview'] = failure(503);
    open('/listening/ielts', { kind: 'listening-ielts' });
    const modes = await screen.findByRole('region', { name: 'Cách luyện khác' });
    expect(await within(modes).findByText(/Chưa tải được số bài/)).toBeTruthy();
    expect(within(modes).queryByText('Chương trình 80 ngày')).toBeNull();
    expect(within(modes).getByRole('link', { name: /Full Test/ })).toBeTruthy();
    expect(await screen.findByRole('table')).toBeTruthy();
  });
});

describe('lesson', () => {
  it('goals, then the exercises: review, continue or start', async () => {
    open('/listening/general/l1?from=general&filter=new', { kind: 'listening-lesson', lessonId: 'l1', origin: 'general' });
    const table = await screen.findByRole('table', { name: 'Bài luyện kèm' });
    expect(within(screen.getByRole('region', { name: 'Mục tiêu' })).getByText('Nghe ngày và giờ')).toBeTruthy();
    const action = (name: string) => within(table).getByRole('link', { name }).getAttribute('href');
    expect(action('Xem lại: Gọi khách sạn')).toBe('/listening/programmes/result/a1?from=general&filter=new');
    expect(action('Làm tiếp: Đổi ngày')).toBe('/listening/programmes/form/f2?from=general&filter=new');
    expect(action('Làm bài: Huỷ phòng')).toBe('/listening/programmes/form/f3?from=general&filter=new');
    expect(within(table).getByText('Lượt 1 · Luyện tập · được nghe lại · 8 câu kiểm tra tự động · 2 câu tự đối chiếu')).toBeTruthy();
    expect(within(table).getByText('4 phút')).toBeTruthy();
    const crumbs = within(screen.getByRole('navigation', { name: 'Vị trí trang' }));
    expect(crumbs.getByRole('link', { name: 'Listening tổng quát' }).getAttribute('href')).toBe('/listening/general?filter=new');
  });

  it('a lesson that is gone has a way back and no retry', async () => {
    replies['/api/listening/lessons/l1'] = failure(404);
    open('/listening/ielts/l1', { kind: 'listening-lesson', lessonId: 'l1', origin: 'ielts' });
    expect(await screen.findByRole('heading', { name: 'Bài học này không còn' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Về IELTS Listening Practice' }).getAttribute('href')).toBe('/listening/ielts');
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });
});

describe('drills by question type', () => {
  it('opens the first type with work left; each row says where the learner is', async () => {
    open('/listening/skills', { kind: 'listening-skills' });
    const table = await screen.findByRole('table', { name: 'Bài luyện: Điền vào form' });
    expect(within(table).getByText('Cao nhất 7 điểm')).toBeTruthy();
    expect(within(table).getByRole('link', { name: 'Làm lại: Form 1' })).toBeTruthy();
    expect(within(table).getByRole('link', { name: 'Xem chữa bài: Form 1' }).getAttribute('href')).toBe('/listening/review?attempt_id=a9&from=drill');
    expect(within(table).getByRole('link', { name: 'Làm tiếp: Form 2' })).toBeTruthy();
    const types = screen.getByRole('combobox', { name: 'Dạng câu hỏi' });
    expect(within(types).getAllByRole('option').map((o) => o.textContent)).toEqual(['Điền vào form · 2', 'Bản đồ / sơ đồ · 1']);

    fireEvent.change(types, { target: { value: 'map' } });
    expect(await screen.findByRole('table', { name: 'Bài luyện: Bản đồ / sơ đồ' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Đã làm' }));
    expect(screen.getByRole('heading', { name: 'Không có bài nào ở trạng thái này.' })).toBeTruthy();
  });

  it('a ?skill= with no drill is said out loud', async () => {
    open('/listening/skills?skill=table', { kind: 'listening-skills' });
    expect(await screen.findByText('Chưa có bài luyện dạng này. Đang mở: Điền vào form.')).toBeTruthy();
  });

  it('unknown history: no status, no score, one neutral action', async () => {
    replies['/api/listening/tests'] = { ...(replies['/api/listening/tests'] as object), attempts_lookup_failed: true };
    open('/listening/skills', { kind: 'listening-skills' });
    const table = await screen.findByRole('table');
    expect(screen.getByText(/Chưa tải được lịch sử làm bài/)).toBeTruthy();
    expect(within(table).getByRole('link', { name: 'Vào bài: Form 1' })).toBeTruthy();
    expect(table.textContent).not.toMatch(/Chưa làm|điểm|Xem chữa bài/);
    expect(screen.queryByRole('group', { name: 'Trạng thái' })).toBeNull();
  });
});

it('another account signs in: the lessons are read again for that account', async () => {
  const props: SkillProgramV2Props = { kind: 'listening-general' };
  const view = open('/listening/general', props);
  await screen.findByRole('link', { name: 'Đặt phòng' });
  replies['/api/listening/programmes/general-listening-practice/lessons'] = { items: LESSONS.slice(2) };
  auth.user = { id: 'learner-2', email: 'b@example.test' };
  view.rerender(<SkillProgramV2 {...props} />);
  await waitFor(() => expect(screen.queryByRole('link', { name: 'Đặt phòng' })).toBeNull());
  expect(await screen.findByRole('link', { name: 'Mua vé' })).toBeTruthy();
});
