// SPEAKING-SINGLE-MODE-RESUME-1 (item 1364): per-question self-study reopens at
// the first question without a finished grade, never re-asks a graded one, and
// finishes when none is left. The real public controller and page shell run;
// recorder, grading transport and tab lock are fakes the test drives.
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PracticeFullTestBridge } from '@/app/(authed-practice)/practice/session/practice-full-test-bridge';
import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { PracticeSessionBoot } from '@/app/(authed-practice)/practice/session/practice-session-boot';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { installPracticePlayerController } from '@/lib/practice-player-lifecycle.mjs';

const runtime = vi.hoisted(() => ({ router: { push: vi.fn(), replace: vi.fn() }, bootstrap: null as any }));
vi.mock('next/navigation', () => ({ useRouter: () => runtime.router }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/lib/practice-session-bootstrap.mjs', async (original) => ({
  ...await original<typeof import('@/lib/practice-session-bootstrap.mjs')>(),
  loadPracticeBootstrap: vi.fn(async () => runtime.bootstrap),
}));

const script = readFileSync('public/js/practice.js', 'utf8');
const win = () => window as any;
let player: ReturnType<typeof installPracticePlayerController>;
let take: { onTick(seconds: number): void; onRecorded(blob: Blob): void } | null;
let submit: ReturnType<typeof vi.fn>;
let complete: ReturnType<typeof vi.fn>;
let submitted: string[];

beforeEach(() => {
  take = null;
  submitted = [];
  runtime.router.replace.mockClear();
  submit = vi.fn(async ({ questionId }: any) => { submitted.push(questionId); return { response_id: `new-${questionId}`, overall_band: 6, transcript: 'hello' }; });
  complete = vi.fn(async (id: string) => ({ session_id: id, status: 'completed' }));
  window.sessionStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const pen = new Proxy({}, { get: () => () => {}, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => pen) as any);
  const actual = window;
  vi.stubGlobal('window', new Proxy(actual, {
    get: (target, key) => (key === 'location'
      ? { replace: vi.fn(), reload: vi.fn(), search: '?session_id=session-one', pathname: '/practice/session' }
      : Reflect.get(target, key, target)),
  }));
  win().getSupabase = () => ({ auth: {
    getSession: async () => ({ data: { session: { user: { id: 'owner-A', email: null } } } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
  } });
  win().api = Object.fromEntries(['get', 'post', 'getWith', 'postWith', 'uploadWith'].map((method) => [method, vi.fn(async () => [])]));
  win().aver = { reportError: vi.fn() };
  let recording = false;
  win().PracticeRecorder = {
    start: async (options: any) => { take = options; recording = true; return true; },
    stop: () => { recording = false; return true; }, reset: () => { recording = false; }, release: vi.fn(), destroy: vi.fn(),
    isStarting: () => false, isRecording: () => recording, getStream: () => null, getAnalyser: () => null, getElapsed: () => 0,
  };
  win().PracticeSubmission = { ownerId: 'owner-A', submit, complete, destroy: vi.fn() };
  new Function('window', script)(window);
  player = installPracticePlayerController(window);
});
afterEach(() => {
  delete (navigator as any).locks;
  cleanup();
  player.cleanup();
  for (const key of ['PracticeApp', 'PracticeRecorder', 'PracticeSubmission', 'PracticeFullTest', 'api', 'getSupabase', '__AVER_RUNTIME_CONFIG__', 'aver']) delete win()[key];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const RESULT = '/result?id=session-one';
const row = (id: string, status = 'completed') => ({ id: `r-${id}`, question_id: id, grading_status: status, feedback: status === 'completed' ? '{}' : '{"_failed":true}' });
const visible = (node: HTMLElement | null) => {
  if (!node) return false;
  for (let at: HTMLElement | null = node; at; at = at.parentElement) if (at.style.display === 'none') return false;
  return true;
};
const noteText = () => {
  const node = document.querySelector<HTMLElement>('[data-prep-resume-note]')!;
  return visible(node) ? node.textContent : '';
};
const counter = () => document.getElementById('prep-q-counter')!.textContent;
const state = () => player.controller.getStateSnapshot();
const startButton = () => document.getElementById('prep-start-btn') as HTMLButtonElement;
const finishGraded = () => document.querySelector<HTMLButtonElement>('[data-prep-finish-graded]')!;
const next = () => document.getElementById('btn-next-q')!;
const finish = () => document.getElementById('btn-finish')!;
const finishNote = () => document.querySelector('[data-finish-note]')?.textContent ?? '';
const SAVE_NOTE = 'Bấm nút này để lưu bài vào Lịch sử và Tiến độ. Quá 24 giờ kể từ lúc bắt đầu bài thì không lưu được nữa.';

const FOLLOWUP = { id: 'f1', question_text: 'Invented follow-up?', question_type: 'followup' };
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;

function mount(sessionData: any, room = false, count = 3, extra: any[] = []) {
  win().__AVER_RUNTIME_CONFIG__ = { examRoomSurfaces: room ? ['speaking'] : [] };
  runtime.bootstrap = {
    source: 'next-native-bootstrap-v1', rendererAffinity: 'next', sessionId: 'session-one', userId: 'owner-A',
    sessionData: { mode: 'practice', part: 1, responses: [], ...sessionData },
    questions: [...Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, question_text: `Invented question ${i + 1}?` })), ...extra],
  };
  render(<AuthProvider><PracticePageShell player={player.controller} /><PracticeFullTestBridge /><PracticeSessionBoot /></AuthProvider>);
}
const prep = () => waitFor(() => expect(state()).toBe('prep'));
async function answer() {
  await waitFor(() => expect(startButton().disabled).toBe(false));
  take = null;
  fireEvent.click(startButton());
  await waitFor(() => expect(take).toBeTruthy());
  await act(async () => { take!.onTick(40); take!.onRecorded(new Blob(['x'.repeat(4000)], { type: 'audio/webm' })); });
  await act(async () => { win().PracticeApp.submitRecording(); });
  await waitFor(() => expect(state()).toBe('feedback'));
}

describe.each([[false], [true]])('room %s', (room) => {
  it('2 of 3 graded: opens question 3 and grades nothing again', async () => {
    mount({ responses: [row('q1'), row('q2')] }, room);
    await prep();
    expect(counter()).toBe('Câu 3 / 3');
    expect(noteText()).toBe('Bạn đã trả lời 2 trên 3 câu. Làm tiếp từ câu 3.');
    expect(visible(finishGraded())).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    await answer();
    expect(submitted).toEqual(['q3']);
    expect([visible(next()), visible(finish())]).toEqual([false, true]);
  });

  it('question 1 failed, 2 and 3 graded: one new answer, then the finish button', async () => {
    mount({ responses: [row('q1', 'failed'), row('q2'), row('q3')] }, room);
    await prep();
    expect(counter()).toBe('Câu 1 / 3');
    expect(noteText()).toBe('Bạn đã xong 2 trên 3 câu. Còn câu 1 chưa chấm được, mời bạn nói lại.');
    await answer();
    expect([visible(next()), visible(finish())]).toEqual([false, true]);
    await act(async () => { win().PracticeApp.nextQuestion(); });
    expect(state()).toBe('feedback');
    fireEvent.click(finish());
    await waitFor(() => expect(runtime.router.replace).toHaveBeenCalledWith(RESULT));
    expect(submitted).toEqual(['q1']);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it.each([[1, 3], [2, 1]])('every question graded, Part %s: one completion, then the result', async (part, count) => {
    mount({ part, responses: ['q1', 'q2', 'q3'].slice(0, count).map((id) => row(id)) }, room, count);
    await waitFor(() => expect(runtime.router.replace).toHaveBeenCalledWith(RESULT));
    expect(complete).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it('the saved answers could not be read: an error, nothing sent', async () => {
    mount({ responses: [], response_lookup_failed: true }, room);
    await waitFor(() => expect(state()).toBe('error'));
    expect(document.getElementById('error-msg')!.textContent).toBe('Chưa tải được các câu đã trả lời. Hãy thử lại.');
    expect(submit).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});

it('question 1 failed, the others never answered: opens question 1, then goes on to 2', async () => {
  mount({ responses: [row('q1', 'failed')] });
  await prep();
  expect(counter()).toBe('Câu 1 / 3');
  expect(noteText()).toBe('Câu 1 chưa chấm được, mời bạn nói lại.');
  expect(visible(finishGraded())).toBe(false);
  await answer();
  fireEvent.click(next());
  await prep();
  expect(counter()).toBe('Câu 2 / 3');
  expect(noteText()).toBe('');
});

it('1 and 3 graded: opens 2, then finishes without asking 3', async () => {
  mount({ responses: [row('q3'), row('q1')] });
  await prep();
  expect(counter()).toBe('Câu 2 / 3');
  await answer();
  expect([visible(next()), visible(finish())]).toEqual([false, true]);
  expect(submitted).toEqual(['q2']);
});

it('only 2 graded: opens 1, and "Câu tiếp theo" goes to 3 without asking 2', async () => {
  mount({ responses: [row('q2')] });
  await prep();
  expect(counter()).toBe('Câu 1 / 3');
  await answer();
  expect([visible(next()), visible(finish())]).toEqual([true, false]);
  fireEvent.click(next());
  await prep();
  expect(counter()).toBe('Câu 3 / 3');
  await answer();
  expect([visible(next()), visible(finish())]).toEqual([false, true]);
  expect(submitted).toEqual(['q1', 'q3']);
});

it('every answer failed: nothing to look at, so no way out is offered', async () => {
  mount({ responses: ['q1', 'q2', 'q3'].map((id) => row(id, 'failed')) });
  await prep();
  expect(counter()).toBe('Câu 1 / 3');
  expect(visible(finishGraded())).toBe(false);
});

it('an answer that keeps failing still has a way out to the graded ones', async () => {
  mount({ responses: [row('q1', 'failed'), row('q2'), row('q3')] });
  await prep();
  expect(visible(finishGraded())).toBe(true);
  expect(finishGraded().textContent).toBe('Xem kết quả các câu đã chấm');
  fireEvent.click(finishGraded());
  await waitFor(() => expect(runtime.router.replace).toHaveBeenCalledWith(RESULT));
  expect(complete).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it('that way out is hidden while recording', async () => {
  mount({ responses: [row('q1', 'failed'), row('q2'), row('q3')] });
  await prep();
  fireEvent.click(startButton());
  await waitFor(() => expect(take).toBeTruthy());
  expect(visible(finishGraded())).toBe(false);
  expect(noteText()).toBe('');
});

it('everything graded while another tab holds the room: completes once, only after this tab may write', async () => {
  let grant: (() => void) | null = null;
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: (_name: string, _opts: unknown, held: (lock: unknown) => unknown) => new Promise((resolve) => { grant = () => resolve(held({ name: 'lock' })); }),
  } });
  mount({ responses: ['q1', 'q2', 'q3'].map((id) => row(id)) }, true);
  await waitFor(() => expect(grant).toBeTruthy());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(complete).not.toHaveBeenCalled();
  expect(runtime.router.replace).not.toHaveBeenCalled();
  await act(async () => { grant!(); });
  await waitFor(() => expect(runtime.router.replace).toHaveBeenCalledWith(RESULT));
  expect(complete).toHaveBeenCalledTimes(1);
});

it('a straight run still goes 1, 2, 3 and says what the last button does', async () => {
  mount({});
  for (const number of [1, 2, 3]) {
    await prep();
    expect(counter()).toBe(`Câu ${number} / 3`);
    expect(noteText()).toBe('');
    expect(visible(finishGraded())).toBe(false);
    await answer();
    expect([visible(next()), visible(finish())]).toEqual([number < 3, number === 3]);
    expect(finishNote()).toBe(number === 3 ? SAVE_NOTE : '');
    if (number < 3) fireEvent.click(next());
  }
  expect(submitted).toEqual(['q1', 'q2', 'q3']);
});

it('one-question class work, already graded: nothing is handed in, and the save line stays out', async () => {
  mount({ class_assignment_item_id: 'item', responses: [row('q1')] }, false, 1);
  await prep();
  expect(complete).not.toHaveBeenCalled();
  expect(noteText()).toBe('');
  await answer();
  expect(visible(finish())).toBe(true);
  expect(finishNote()).toBe('');
});

it('class work known only by its task: nothing is handed in', async () => {
  mount({ class_task: { item_id: 'item' }, responses: [row('q1')] }, false, 1);
  await prep();
  expect(complete).not.toHaveBeenCalled();
  expect(noteText()).toBe('');
});

it.each([['a mock exam', { sitting_id: 'sitting' }], ['a Full Test run', { full_test_attempt_id: 'attempt' }]])('%s keeps opening question 1', async (_what, extra) => {
  mount({ ...extra, responses: [row('q1'), row('q2')] });
  await prep();
  expect(counter()).toBe('Câu 1 / 3');
  expect(noteText()).toBe('');
});

it('Theo Part keeps its own rule: an answer that failed still counts as given', async () => {
  mount({ mode: 'test_part', responses: [row('q1', 'failed'), row('q2')] });
  await prep();
  expect(document.getElementById('prep-q-text')!.textContent).toBe('Invented question 3?');
  expect(noteText()).toBe('');
  expect(visible(finishGraded())).toBe(false);
});

describe('Part 3 with its optional follow-up question', () => {
  const PART3 = { part: 3, followup_enabled: true };

  it('all three graded, follow-up not answered: opens it, counts it apart, and "Bỏ qua" finishes', async () => {
    mount({ ...PART3, responses: ['q1', 'q2', 'q3'].map((id) => row(id)) }, false, 3, [FOLLOWUP]);
    await prep();
    expect(counter()).toBe('Câu hỏi nối tiếp');
    expect(noteText()).toBe('Bạn đã trả lời đủ 3 câu. Còn câu hỏi nối tiếp, bạn có thể bỏ qua.');
    expect([visible(button('btn-skip-followup')), visible(finishGraded())]).toEqual([true, false]);
    fireEvent.click(button('btn-skip-followup'));
    await waitFor(() => expect(runtime.router.replace).toHaveBeenCalledWith(RESULT));
    expect(complete).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it('follow-up failed: opens it again and it can still be skipped', async () => {
    mount({ ...PART3, responses: [row('q1'), row('q2'), row('q3'), row('f1', 'failed')] }, false, 3, [FOLLOWUP]);
    await prep();
    expect(noteText()).toBe('Câu hỏi nối tiếp chưa chấm được, bạn có thể nói lại hoặc bỏ qua.');
    expect([visible(button('btn-skip-followup')), visible(finishGraded())]).toEqual([true, false]);
  });

  it('question 2 failed, follow-up not answered: opens 2, with the way out, and the follow-up comes after', async () => {
    mount({ ...PART3, responses: [row('q1'), row('q2', 'failed'), row('q3')] }, false, 3, [FOLLOWUP]);
    await prep();
    expect(counter()).toBe('Câu 2 / 3');
    expect(noteText()).toBe('Bạn đã xong 2 trên 3 câu. Còn câu 2 chưa chấm được, mời bạn nói lại.');
    expect(visible(finishGraded())).toBe(true);
    await answer();
    fireEvent.click(next());
    await prep();
    expect(counter()).toBe('Câu hỏi nối tiếp');
    expect(noteText()).toBe('');
  });

  it('question 2 has no answer although the follow-up is graded: the follow-up is not counted as one of the three', async () => {
    mount({ ...PART3, responses: [row('q1'), row('q3'), row('f1')] }, false, 3, [FOLLOWUP]);
    await prep();
    expect(counter()).toBe('Câu 2 / 3');
    expect(noteText()).toBe('Bạn đã trả lời 2 trên 3 câu. Làm tiếp từ câu 2.');
    expect(visible(finishGraded())).toBe(false);
  });

  it('follow-up graded as well: one completion, then the result', async () => {
    mount({ ...PART3, responses: ['q1', 'q2', 'q3', 'f1'].map((id) => row(id)) }, false, 3, [FOLLOWUP]);
    await waitFor(() => expect(runtime.router.replace).toHaveBeenCalledWith(RESULT));
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it.each([['the last question', ['q1', 'q2'], []], ['a failed one in the middle', ['q1', 'q3'], ['q2']]])('reopened on %s: the follow-up is offered and the save line names "Xong phiên"', async (_what, graded, failed) => {
    mount({ ...PART3, responses: [...graded.map((id) => row(id)), ...failed.map((id) => row(id, 'failed'))] });
    await prep();
    await answer();
    expect([visible(button('btn-followup')), visible(next()), visible(finish())]).toEqual([true, false, true]);
    expect(finish().textContent).toBe('Xong phiên');
    expect(finishNote()).toBe(SAVE_NOTE.replace('nút này', '“Xong phiên”'));
  });
});
