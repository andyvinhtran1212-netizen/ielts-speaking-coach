// EXAM-IMAGE-LOAD-FAIL-1: which read each room makes for a picture that does not load, and that nothing else moves.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';
import { WritingExamRoom } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room';

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
const picture = (name: RegExp | string) => screen.findByRole('img', { name }) as Promise<HTMLImageElement>;
const hiddenTag = () => document.querySelector('[data-exam-image="failed"] img') as HTMLImageElement;
/** First load fails, one press, the old address fails again: the room is asked. */
async function failThenPress(img: HTMLElement, name = 'Load the picture again') {
  fireEvent.error(img);
  fireEvent.click(screen.getByRole('button', { name }));
  fireEvent.error(hiddenTag());
  await settle();
}
const surfaces = (...list: string[]) => Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'staging', examRoomSurfaces: list } });

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  Object.assign(window, { renderMarkdown: (text: string) => `<p>${text}</p>`, MockHook: undefined });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/');
});

// ---- Reading ---------------------------------------------------------------

function readingApi() {
  let boots = 0;
  const started = new Date(Date.now() - 60_000).toISOString();
  const paper = (n: number) => ({
    test: {
      test_id: 'test-1', title: n === 1 ? 'Invented paper' : 'Another title', time_limit_minutes: 60, total_questions: 3,
      passages: [{ passage_order: 1, title: 'Passage one', body_markdown: 'Body' }],
      questions: [
        { q_num: 1, passage_order: 1, question_type: 'diagram_label_completion', prompt: 'Top part', payload: { image_url: `/pump.png?t=${n}` } },
        { q_num: 2, passage_order: 1, question_type: 'diagram_label_completion', prompt: 'Lower part', payload: { image_url: `/pump.png?t=${n}` } },
        { q_num: 3, passage_order: 1, question_type: 'short_answer', prompt: 'Who?', payload: { image_url: `/card.png?t=${n}` } },
      ],
    },
    in_progress: { attempt_id: 'attempt-1', started_at: started, time_limit_minutes: 60, answers: [], renderer_affinity: 'next', attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-1' },
  });
  const api = {
    get: vi.fn(),
    getWith: vi.fn(async (url: string, _headers?: unknown, _options?: any) => (url.includes('/boot') ? paper(boots += 1) : {})),
    postWith: vi.fn(async (url: string) => (url.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : { attempt_id: 'attempt-1' })),
    patchWith: vi.fn(async (_url: string, body: { q_num: number }) => ({ attempt_id: 'attempt-1', q_num: body.q_num })),
  };
  Object.assign(window, { api });
  return api;
}

it.each([['new room', ['reading']], ['classic page', []]])('Reading, %s: reads the paper once with class item and sitting, takes the address only', async (_name, on) => {
  surfaces(...on);
  const api = readingApi();
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1&class_item=ci-1&sitting_id=sit-1');
  render(<ReadingExamSession />);
  fireEvent.click(await screen.findByRole('button', { name: /^(Continue|Resume test)$/ }));
  const run = await picture(/questions 1–2/);
  const box = screen.getByRole('textbox', { name: 'Answer 1' }) as HTMLInputElement;
  await waitFor(() => expect(box.readOnly).toBe(false));
  fireEvent.change(box, { target: { value: 'handle' } });
  await settle();
  api.getWith.mockClear();
  const writes = api.postWith.mock.calls.length;
  await failThenPress(run);

  const boots = api.getWith.mock.calls.filter(([url]) => String(url).includes('/boot'));
  expect(boots).toHaveLength(1);
  const asked = new URL(String(boots[0][0]), 'http://x');
  expect([asked.pathname, asked.searchParams.get('class_item'), asked.searchParams.get('sitting_id')]).toEqual(['/api/reading/test/test-1/boot', 'ci-1', 'sit-1']);
  expect(boots[0][2]).toMatchObject({ noRedirect: true });
  expect(hiddenTag().getAttribute('src')).toMatch(/^\/pump\.png\?t=[2-9]/);
  // One line for the two questions that share the picture; question 3 keeps its own picture and address.
  expect(screen.getAllByRole('alert').filter((node) => /picture/i.test(node.textContent || ''))).toHaveLength(1);
  expect((await picture('Question 3 diagram')).getAttribute('src')).toBe('/card.png?t=1');
  expect(box.value).toBe('handle');
  expect(document.body.contains(box)).toBe(true);
  expect(screen.queryByText(/Another title/)).toBeNull();
  expect(api.postWith.mock.calls.length).toBe(writes);
});

// ---- Listening -------------------------------------------------------------

function listeningApi(variant: 'plan_label' | 'notes_completion', sitting?: string) {
  let reads = 0;
  const paper = (n: number) => ({
    id: 'paper-a', title: 'Invented listening', test_type: 'mini', audio_url: 'https://fixture.test/audio.wav',
    sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'ex-a', payload: {
      variant, map_image_url: `/town.png?t=${n}`, metadata: { letter_options: ['A', 'B'] },
      questions: [{ q_num: 1, prompt: 'Library' }, { q_num: 2, prompt: 'Bank' }],
    } }] }],
  });
  const attempt = { attempt_id: 'attempt-a', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next', attempt_purpose: sitting ? 'mock_delivery' : 'practice', mock_sitting_id: sitting ?? null };
  const read = vi.fn(async (path: string, _headers?: unknown, _options?: any) => {
    if (path.includes('/in-progress')) return { attempt };
    if (path.endsWith('/review-flags')) return { attempt_id: 'attempt-a', protocol: 'question-cas-v1', review_flags: [] };
    if (/\/(tests\/paper-a(\?|$)|player-preview)/.test(path)) return paper(reads += 1);
    return { attempt_id: 'attempt-a', status: 'in_progress' };
  });
  const api = {
    get: read, getWith: read,
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      throw Object.assign(new Error('Not found'), { status: 404 });
    }),
    patchWith: vi.fn(async () => ({ ok: true })), putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.assign(window, { api });
  return api;
}
const paperReads = (api: ReturnType<typeof listeningApi>) => api.get.mock.calls.map(([path]) => String(path)).filter((path) => /\/(tests\/paper-a(\?|$)|player-preview)/.test(path));

it.each([
  ['new room, map', ['listening'], 'plan_label'],
  ['new room, picture above the notes', ['listening'], 'notes_completion'],
  ['classic page, map', [], 'plan_label'],
] as const)('Listening, %s: sends class item, sitting and attempt', async (_name, on, variant) => {
  surfaces(...on);
  const api = listeningApi(variant, 'sit-1');
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a&class_item=ci-1&sitting_id=sit-1');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: /^(Resume test|Continue)$/ }));
  const map = await picture(/questions 1 to 2/i);
  api.get.mockClear();
  await failThenPress(map);
  const reads = paperReads(api);
  expect(reads).toHaveLength(1);
  const sent = new URL(reads[0], 'http://x').searchParams;
  expect([sent.get('class_item'), sent.get('sitting_id'), sent.get('attempt_id')]).toEqual(['ci-1', 'sit-1', 'attempt-a']);
  expect(hiddenTag().getAttribute('src')).toMatch(/^\/town\.png\?t=[2-9]/);
  fireEvent.load(hiddenTag());
  expect(screen.getByRole('img', { name: /questions 1 to 2/i })).toBeTruthy();
});

it('Listening: a refused read keeps the line and the learner in the room', async () => {
  surfaces('listening');
  const api = listeningApi('plan_label');
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  const map = await picture(/questions 1 to 2/i);
  api.get.mockImplementation(async () => { throw Object.assign(new Error('closed'), { status: 409 }); });
  await failThenPress(map);
  expect(screen.getByText('This picture still did not load. Check your connection, then try again.')).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Answer 1' })).toBeTruthy();
  expect(api.get.mock.lastCall?.[2]).toMatchObject({ noRedirect: true });
});

it('Listening, admin preview: reads the preview, not the learner paper', async () => {
  surfaces('listening');
  const api = listeningApi('plan_label');
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a&admin_preview=1');
  render(<ListeningTestSession />);
  const map = await picture(/questions 1 to 2/i);
  api.get.mockClear();
  await failThenPress(map);
  expect(paperReads(api)).toEqual(['/admin/listening/tests/paper-a/player-preview']);
});

// ---- Mock Writing ----------------------------------------------------------

it.each([['new room', ['mock']], ['classic frame', []]])('Mock Writing, %s: asks the sitting for the chart and keeps the text', async (_name, on) => {
  surfaces(...on);
  let reads = 0;
  const get = vi.fn(async (_path: string) => {
    reads += 1;
    return {
      sitting: { id: 'sit-1', user_id: 'learner-1', status: 'lrw_in_progress', writing_submission: {} },
      exam: { reading_title: 'Mock', writing_minutes: 60, review_sla_days: 3, writing_task1: { title: 'Chart', prompt_text: 'Describe the chart.', prompt_image_url: `/chart.png?t=${reads}` } },
      exam_mode: 'sequential', active_section: 'writing', collected_section: null, section_time_left_seconds: 3000, section_duration_seconds: 3600,
    };
  });
  const post = vi.fn(async () => ({}));
  Object.assign(window, { api: { get, getWith: get, post, postWith: post } });
  window.history.replaceState(null, '', '/mock-exam?sitting=sit-1');
  render(<MockExamRunner />);
  const chart = await picture('Task 1 chart or illustration');
  const box = screen.getAllByRole('textbox')[0] as HTMLTextAreaElement;
  await waitFor(() => expect(box.readOnly || box.disabled).toBe(false));
  fireEvent.change(box, { target: { value: 'The chart shows' } });
  get.mockClear();
  await failThenPress(chart);
  expect(get.mock.calls.map(([path]) => path)).toEqual(['/api/mock-exams/sittings/sit-1']);
  expect(hiddenTag().getAttribute('src')).toMatch(/^\/chart\.png\?t=[2-9]/);
  expect(box.value).toBe('The chart shows');
});

it.each([['new room', ['mock']], ['classic frame', []]])('Mock Writing, %s: a read that never answers gives the button back', async (_name, on) => {
  surfaces(...on);
  const state = {
    sitting: { id: 'sit-1', user_id: 'learner-1', status: 'lrw_in_progress', writing_submission: {} },
    exam: { reading_title: 'Mock', writing_minutes: 60, review_sla_days: 3, writing_task1: { title: 'Chart', prompt_text: 'Describe the chart.', prompt_image_url: '/chart.png' } },
    exam_mode: 'sequential', active_section: 'writing', collected_section: null, section_time_left_seconds: 3000, section_duration_seconds: 3600,
  };
  let silent = false;
  const get = vi.fn(async () => (silent ? new Promise(() => {}) : state));
  const post = vi.fn(async () => ({}));
  Object.assign(window, { api: { get, getWith: get, post, postWith: post } });
  window.history.replaceState(null, '', '/mock-exam?sitting=sit-1');
  render(<MockExamRunner />);
  const chart = await picture('Task 1 chart or illustration');
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    silent = true;
    await failThenPress(chart);
    const button = screen.getByRole('button', { name: 'Load the picture again' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(button.getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByText('This picture still did not load. Check your connection, then try again.')).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

// ---- Writing ---------------------------------------------------------------

it('Writing: asks the assignment for the chart, in Vietnamese, and keeps the text', async () => {
  const paper = (n: number) => ({
    assignment: { id: 'asg-1', name: 'Bài thử', writing_prompts: { task_type: 'task1_academic', title: 'Đề', prompt_text: 'Viết.', prompt_image_url: `/chart.png?t=${n}` } },
    draft: { draft_text: 'Bài đang viết', updated_at: '2026-11-30T08:00:00Z' }, timer: { is_timed: false },
  });
  const api = { patchWith: vi.fn(async () => ({ assignment_id: 'asg-1' })), postWith: vi.fn(), getWith: vi.fn(async () => paper(2)) };
  const host: RoomHost = {
    api, accountId: 'learner-1', isDead: () => false,
    preflight: async () => ({ kind: 'ready', data: paper(1), timer: null }),
    reconcile: async () => null, refreshLists: async () => {}, pageNotice: () => {}, runSpellCheck: async () => [],
    storage: () => window.localStorage, tabStorage: () => window.sessionStorage, returnHref: () => null,
  };
  (window as any).WritingSubmitReceipt = { read: () => null, begin: () => null, normalizeAck: () => null, remove: () => {} };
  const controller = createWritingRoomController(host, 'asg-1', () => {});
  render(<WritingExamRoom controller={controller} />);
  controller.start();
  const chart = await picture(/Biểu đồ/);
  api.getWith.mockClear();
  await failThenPress(chart, 'Tải lại hình');
  expect(api.getWith.mock.calls.map((call: any[]) => call[0])).toEqual(['/api/writing/my-assignments/asg-1']);
  expect(hiddenTag().getAttribute('src')).toBe('/chart.png?t=2');
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Bài đang viết');
  controller.dispose();
});

// ---- Listening programme ---------------------------------------------------

it('Listening programme: only draws the tag again', async () => {
  const getWith = vi.fn(async (url: string) => (url.endsWith('/guided-state') ? { assisted: false, items: [] } : {
    title: 'Invented form', scoring_policy: 'report_only', programme_id: 'general-listening-practice', listening_lesson_id: 'l-1', replay_policy: 'allowed', audio_url: '/a.mp3', audio_granularity: 'question',
    sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions: [{ q_num: 1, source_item_id: 's-1', prompt: 'Look', response_type: 'single_choice', options: { A: 'x', B: 'y' }, visual_url: '/plan.png', visual_accessibility: 'Floor plan' }] } }] }],
  }));
  Object.assign(window, { api: { getWith, postWith: vi.fn(async () => ({ attempt_id: 'at-1', answers: [] })), patchWith: vi.fn(async () => ({})) } });
  render(<ProgrammeFormRunner testId="form-1" />);
  const plan = await picture('Floor plan');
  getWith.mockClear();
  await failThenPress(plan, 'Tải lại hình');
  expect(getWith).not.toHaveBeenCalled();
  expect(screen.getByText('Hình vẫn chưa tải được. Bạn kiểm tra mạng rồi thử lại.')).toBeTruthy();
});
