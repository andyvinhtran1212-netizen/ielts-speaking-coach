// SPEAKING-UNFINISHED-SAME-TOPIC-1 (item 1318): choosing a topic that has an
// unfinished run asks first. The real start controller and tab storage run.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: any) => <main>{children}</main>,
  useLearnerMe: () => ({ status: 'ready', me: { permissions: ['practice_part', 'practice_single'] } }),
}));

import { SpeakingTopics } from '@/components/learner/speaking-setup/speaking-topics';

const ME = '550e8400-e29b-41d4-a716-446655440001';
const OLD = '11111111-1111-4111-8111-111111111111';
const hour = 3_600_000;
const run = (extra: any = {}) => ({
  id: OLD, status: 'in_progress', mode: 'practice', part: 1, topic: 'Hometown', started_at: '2026-12-29T02:12:00Z',
  resume_expires_at: new Date(Date.now() + hour).toISOString(), sitting_id: null, class_assignment_item_id: null,
  full_test_attempt_id: null, ...extra,
});
const TOPICS = [{ id: 't1', title: 'Hometown', category: null, part: 1 }, { id: 't2', title: 'Work', category: null, part: 1 }];
// Same filters, order and paging as GET /sessions, over the rows of `answer`.
const paged = (rows: unknown, path: string) => {
  if (!Array.isArray(rows)) return rows;
  const query = new URLSearchParams(path.split('?')[1]);
  const [page, size] = [Number(query.get('page')), Number(query.get('page_size'))];
  const hits = rows.filter((row) => row.topic.toLowerCase().includes(query.get('search')!.toLowerCase()));
  return { sessions: hits.slice((page - 1) * size, page * size), total: hits.length, page, page_size: size, total_pages: Math.ceil(hits.length / size) };
};
const post = vi.fn();
const assign = vi.fn();
let looks: string[];
let answer: (signal: AbortSignal) => unknown;

beforeEach(() => {
  looks = [];
  answer = () => [run()];
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/speaking?tab=practice');
  const real = window.location;
  vi.stubGlobal('location', new Proxy({}, { get: (_t, key) => (key === 'assign' ? assign : (real as any)[key]) }));
  HTMLDialogElement.prototype.showModal = function show() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  post.mockImplementation(async (_p: string, body: any) => ({ session_id: body.client_session_id }));
  const getWith = async (path: string, _h: unknown, opts: any) => {
    if (path === '/topics') return TOPICS;
    if (path.startsWith('/sessions?')) { looks.push(path); return paged(await answer(opts.signal), path); }
    throw new Error(path);
  };
  (window as any).api = { get: getWith, getWith, post, postWith: post };
  (window as any).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: ME }, access_token: 'tok' } }, error: null }) },
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

const open = async () => { render(<SpeakingTopics accountId={ME} />); await act(async () => {}); };
const topic = (title = 'Hometown') => screen.getByRole('button', { name: `Bắt đầu: ${title}` });
const click = async (node: HTMLElement) => { await act(async () => { fireEvent.click(node); }); };
const box = () => screen.queryByRole('dialog');
const choose = (name: string) => click(within(box()!).getByRole('button', { name }));
const created = () => post.mock.calls.filter(([path]) => path === '/sessions').map(([, body]) => body.client_session_id);
const opened = () => assign.mock.calls.map(([href]) => new URL(href, 'http://x').searchParams.get('session_id'));
const busy = (title?: string) => topic(title).getAttribute('aria-disabled') === 'true';

it('asks before any request to start, and "Làm tiếp" opens the unfinished run', async () => {
  await open();
  await click(topic());
  expect(looks).toEqual(['/sessions?status=in_progress&part=1&search=Hometown&page=1&page_size=100']);
  expect(within(box()!).getByRole('heading').textContent).toBe('Bạn đang làm dở chủ đề này');
  expect(box()!.textContent).toContain('Bạn bắt đầu lúc 09:12 ngày 29/12. Làm tiếp thì vào lại bài đó và giữ các câu đã gửi.');
  expect(busy()).toBe(false);
  await choose('Làm tiếp');
  expect(post).not.toHaveBeenCalled();
  expect(opened()).toEqual([OLD]);
  expect(box()).toBeNull();
  expect(busy()).toBe(true);
  // Back restores the page as it was left.
  await act(async () => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
  expect(busy()).toBe(false);
});

it('"Bắt đầu lại" makes one new run and leaves the old one alone', async () => {
  await open();
  await click(topic());
  await choose('Bắt đầu lại');
  expect(post).toHaveBeenCalledTimes(1);
  expect(created()[0]).not.toBe(OLD);
  expect(opened()).toEqual(created());
});

it.each([
  ['another way of practising', { mode: 'test_part' }], ['expired', { resume_expires_at: '2026-01-01T00:00:00Z' }],
  ['homework', { class_assignment_item_id: 'item' }],
])('does not ask about a run that is %s', async (_why, extra) => {
  answer = () => [run(extra)];
  await open();
  await click(topic());
  expect(box()).toBeNull();
  expect(created()).toHaveLength(1);
});

const newer = (count: number, extra: any) => Array.from({ length: count }, (_, i) => run({ id: `newer-${i}`, started_at: '2026-12-30T02:12:00Z', ...extra }));

it.each([
  ['of other topics', 60, { topic: 'Work' }, 1], ['of the same topic practised another way', 100, { mode: 'test_part' }, 2],
])('asks although newer unfinished runs %s come first', async (_why, count, extra, reads) => {
  answer = () => [...newer(count, extra), run()];
  await open();
  await click(topic());
  expect(looks).toHaveLength(reads);
  expect(post).not.toHaveBeenCalled();
  await choose('Làm tiếp');
  expect(opened()).toEqual([OLD]);
});

it.each([
  ['special characters', 'Food & drink: 50% off?', 'Food & drink: 50% off?'],
  ['more than the 200 characters the server takes', 'a'.repeat(230), 'a'.repeat(200)],
])('finds the run of a topic with %s', async (_why, title, sent) => {
  TOPICS[1].title = title;
  answer = () => [run({ topic: title })];
  try {
    await open();
    await click(topic(title));
    expect(new URL(looks[0], 'http://x').searchParams.get('search')).toBe(sent);
    await choose('Làm tiếp');
    expect(opened()).toEqual([OLD]);
  } finally { TOPICS[1].title = 'Work'; }
});

it('still asks about a run it found when a later page fails', async () => {
  answer = () => {
    if (looks.length > 1) throw Object.assign(new Error('down'), { status: 500 });
    return [run(), ...newer(100, { mode: 'test_part' })];
  };
  await open();
  await click(topic());
  expect(looks).toHaveLength(2);
  await choose('Làm tiếp');
  expect(opened()).toEqual([OLD]);
});

it.each([
  ['fails', () => { throw Object.assign(new Error('down'), { status: 500 }); }],
  ['has another shape', () => ({ sessions: { 0: run() } })],
])('starts as before when the look %s', async (_why, reply) => {
  answer = reply;
  await open();
  await click(topic());
  expect(box()).toBeNull();
  expect(opened()).toEqual(created());
  expect(created()).toHaveLength(1);
});

it('waits two seconds at most, locks the whole list meanwhile, and ignores the late answer', async () => {
  let late: (rows: unknown) => void = () => {};
  let signal: AbortSignal | undefined;
  answer = (given) => { signal = given; return new Promise((resolve) => { late = resolve; }); };
  await open();
  vi.useFakeTimers();
  await click(topic());
  expect(busy()).toBe(true);
  await click(topic());
  await click(topic('Work'));
  expect(looks).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1900); });
  expect(post).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(created()).toHaveLength(1);
  expect(signal!.aborted).toBe(true);
  await act(async () => { late([run()]); });
  expect(box()).toBeNull();
});

it.each([
  ['the way of practising changes', () => fireEvent.click(screen.getByRole('radio', { name: /Theo Part/ }))],
  ['the learner opens "Dùng đề của bạn"', () => fireEvent.click(screen.getByRole('button', { name: 'Dùng đề của bạn' }))],
  ['the page goes away', () => cleanup()],
])('drops the answer when %s', async (_why, leave) => {
  let reply: (rows: unknown) => void = () => {};
  answer = () => new Promise((resolve) => { reply = resolve; });
  await open();
  await click(topic());
  await act(async () => { leave(); });
  await act(async () => { reply([run()]); });
  expect(screen.queryByText('Bạn đang làm dở chủ đề này')).toBeNull();
  expect(post).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});

it('closing the box frees the list and gives the focus back to the row', async () => {
  await open();
  topic().focus();
  await click(topic());
  await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
  expect(document.activeElement?.textContent).toContain('Làm tiếp');
  await choose('Đóng');
  expect(box()).toBeNull();
  expect(document.activeElement).toBe(topic());
  expect(busy()).toBe(false);
  expect(post).not.toHaveBeenCalled();
  await click(topic('Work'));
  expect(created()).toHaveLength(1);
});

it('an earlier failure is not shown under the next topic', async () => {
  answer = () => [run()];
  post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await open();
  await click(topic('Work'));
  expect(screen.getByRole('alert')).toBeTruthy();
  await click(topic());
  await choose('Đóng');
  const row = topic().closest('[role="row"]') as HTMLElement;
  expect(within(row).queryByRole('alert')).toBeNull();
});

// The reply to the first start is lost, but the server has made the run.
async function lostReply() {
  answer = () => [];
  post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await open();
  await click(topic());
  const [id] = created();
  answer = () => [run({ id })];
  await click(topic());
  expect(box()).toBeTruthy();
  return id;
}

it('after a lost reply, "Bắt đầu lại" is a new run, not the old one sent again', async () => {
  const first = await lostReply();
  await choose('Bắt đầu lại');
  expect(created()).toHaveLength(2);
  expect(created()[1]).not.toBe(first);
});

it('after a lost reply, "Làm tiếp" also forgets the resend code of that run', async () => {
  const first = await lostReply();
  await choose('Làm tiếp');
  expect(opened()).toEqual([first]);
  expect(window.sessionStorage.length).toBe(0);
});

it('a run the list does not name keeps its resend code', async () => {
  answer = () => [];
  post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await open();
  await click(topic());
  await click(topic());
  expect(created()[1]).toBe(created()[0]);
});
