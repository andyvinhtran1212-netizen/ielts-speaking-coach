// MOCK-CUSTOM-COMBO-1 (item 1235): a class exam with other parts than the full
// IELTS set. The rooms show the tasks the exam set, named by their real type.
// All prompts are invented.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('sitting=sit-1') }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { MockWritingRoom } from '@/app/(authed-mock-exam)/mock-exam/mock-writing-room';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { normalizeMockExamState } from '@/lib/mock-exam-model.mjs';

type Slots = [string | null, string | null];
const prompt = (type: string | null, n: number) => type && ({
  id: `w${n}`, task_type: type, title: `Fake prompt ${n}`, prompt_text: `Invented question ${n}.`,
  prompt_image_url: type.startsWith('task1') ? `https://fixture.test/chart-${n}.png` : null,
});
const serverState = ([first, second]: Slots) => ({
  sitting: {
    id: 'sit-1', user_id: 'learner-1', mock_exam_id: 'exam-1', status: 'lrw_in_progress', writing_submitted_at: null,
    writing_submission: { task1: { text: '', submitted_at: null }, task2: { text: '', submitted_at: null } },
  },
  exam: {
    listening_test_id: null, reading_test_code: null, reading_title: 'Fake custom exam',
    writing_task1: prompt(first, 1), writing_task2: prompt(second, 2),
    writing_tasks_set: ['task1', 'task2'].filter((_, index) => [first, second][index]),
    writing_minutes: 40, review_sla_days: 3,
  },
  exam_mode: 'sequential', assigned_skills: null, active_section: 'writing', collected_section: null,
  section_time_left_seconds: 2400, section_duration_seconds: 2400,
});

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
});
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'staging', examRoomSurfaces: [] });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).api;
});

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** The room learners use today: the older page, no new-room switch. */
async function openCurrentRoom(slots: Slots) {
  const post = vi.fn(async (_path: string, _body?: unknown) => ({}));
  const get = vi.fn(async () => serverState(slots));
  (window as any).api = { get, getWith: get, post, postWith: post };
  render(<MockExamRunner />);
  await advance(100);
  return post;
}

describe('current Writing room, custom exam', () => {
  it('one Task 2 in the first slot: one tab, Task 2 rules, saved to the first slot', async () => {
    const post = await openCurrentRoom(['task2', null]);
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByRole('tab').textContent).toContain('Task 2');
    const box = screen.getByLabelText('Answer for Task 2') as HTMLTextAreaElement;
    expect(screen.getByText('Invented question 1.')).toBeTruthy();
    expect(document.body.textContent).toContain('250');
    expect(document.body.textContent).not.toContain('150');
    // No Task 1 in this exam to compare the weight with.
    expect(document.body.textContent).not.toContain('Worth twice');
    fireEvent.change(box, { target: { value: 'My fake essay' } });
    await advance(16_000);
    const saved = post.mock.calls.find(([path]) => String(path).endsWith('/writing'));
    expect(saved?.[1]).toMatchObject({ task1_text: 'My fake essay' });
  });

  it('two Task 1s: told apart as 1A and 1B, both with a chart and the 150-word minimum', async () => {
    await openCurrentRoom(['task1_academic', 'task1_general']);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent?.slice(0, 7))).toEqual(['Task 1A', 'Task 1B']);
    expect(document.querySelector('.me-prompt-image')?.getAttribute('src')).toBe('https://fixture.test/chart-1.png');
    fireEvent.click(tabs[1]);
    expect(screen.getByLabelText('Answer for Task 1B')).toBeTruthy();
    expect(document.querySelector('.me-prompt-image')?.getAttribute('src')).toBe('https://fixture.test/chart-2.png');
    expect(document.body.textContent).not.toContain('250');
  });

  it('the IELTS pair keeps its two tabs and its weight note', async () => {
    await openCurrentRoom(['task1_academic', 'task2']);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent?.slice(0, 6))).toEqual(['Task 1', 'Task 2']);
    fireEvent.click(tabs[1]);
    expect(document.body.textContent).toContain('Worth twice as much as Task 1');
  });
});

describe('new Writing room, custom exam', () => {
  const open = (slots: Slots) => render(<MockWritingRoom
    state={normalizeMockExamState(serverState(slots), 'sit-1') as any} ownerKey="learner-1" locked={false} readOnly={false}
    register={() => {}} saveWriting={async () => ({})} onSaveStatus={() => {}} storage={localStorage}
  />);

  it.each([
    [['task2', null], ['Task 2Words: 0 · minimum 250']],
    [[null, 'task1_general'], ['Task 1Words: 0 · minimum 150']],
    [['task1_academic', 'task1_academic'], ['Task 1AWords: 0 · minimum 150', 'Task 1BWords: 0 · minimum 150']],
  ] as Array<[Slots, string[]]>)('slots %j show %j', (slots, tabs) => {
    open(slots);
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(tabs);
  });
});

describe('short Listening paper', () => {
  const paper = {
    id: 'lis-short', title: 'Fake short paper', test_type: 'mini', audio_url: 'https://fixture.test/a.mp3', audio_duration_seconds: 240,
    sections: [{ section_num: 1, title: 'Part 1', exercises: [{
      id: 'ex-1', exercise_type: 'dictation_gap_fill', payload: { questions: [{ q_num: 1, prompt: 'Invented gap ____' }] },
    }] }],
  };
  async function openPaper(sittingId: string | null) {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/attempts/in-progress')) return { attempt: {
        attempt_id: 'att-1', started_at: new Date().toISOString(), server_now: new Date().toISOString(), answers: [],
        renderer_affinity: 'next', attempt_purpose: sittingId ? 'mock_delivery' : 'practice', mock_sitting_id: sittingId,
      } };
      return paper;
    });
    const send = vi.fn(async () => ({ renderer_affinity: 'next', ok: true }));
    (window as any).api = { get, getWith: get, post: send, postWith: send, patchWith: send, putWith: send };
    window.history.replaceState(null, '', `/listening/test/session?id=lis-short${sittingId ? `&sitting_id=${sittingId}&mock_embed=1` : ''}`);
    render(<ListeningTestSession />);
    await advance(200);
    const resume = screen.queryByRole('button', { name: 'Resume test' });
    if (resume) fireEvent.click(resume);
    await advance(200);
  }

  it('plays once with no seek bar inside an exam, and keeps the seek bar in practice', async () => {
    await openPaper(null);
    expect(screen.getByRole('slider', { name: 'Audio progress' })).toBeTruthy();
    cleanup();
    await openPaper('sit-1');
    expect(screen.queryByRole('slider', { name: 'Audio progress' })).toBeNull();
    expect(screen.getByText(/You cannot pause, rewind or play it again/)).toBeTruthy();
  });
});
