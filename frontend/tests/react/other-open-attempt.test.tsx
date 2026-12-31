// CLASS-START-CLOSES-PRACTICE-1 (item 966, D-1245): pressing Start tells the learner first when it
// would close another open attempt at the same test, in the room and on the old page, for both skills.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
const user = vi.hoisted(() => ({ id: 'learner-a', email: 'learner@example.test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const listeningTest = { id: 'paper-a', title: 'Fake Listening', test_type: 'mini', audio_url: 'https://fixture.test/audio.wav',
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'exercise-a', exercise_type: 'dictation_gap_fill', payload: {
    questions: [{ q_num: 1, prompt: 'Prompt 1' }],
    template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
  } }] }] };
const readingTest = { test_id: 'paper-a', title: 'Fake Reading', time_limit_minutes: 60, total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage one', body_markdown: 'Body one' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who wrote it?' }] };

/** What the server answers. */
let own: Record<string, unknown> | null;
let other: Record<string, unknown> | undefined;
let refusal: unknown;
let created: string[];
let agreed: unknown[];
let elsewhere: Record<string, unknown> | null;
const attempt = (id: string, extra = {}) => ({ attempt_id: id, started_at: new Date().toISOString(), time_limit_minutes: 60,
  answers: [{ q_num: 1, user_answer: 'dog' }], renderer_affinity: 'next', attempt_purpose: 'practice', ...extra });
const field = () => (other ? { other_open_attempt: other } : {});

async function read(path: string) {
  if (path.endsWith('/review-flags')) return { attempt_id: 'new', protocol: 'question-cas-v1', review_flags: [] };
  if (path.includes('/boot')) return { test: readingTest, in_progress: own, ...field() };
  if (path.includes('/in-progress')) return path.includes('class_item') || !elsewhere ? { attempt: own, ...field() } : { attempt: elsewhere };
  return path.includes('/listening/') ? listeningTest : {};
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  own = null; other = undefined; refusal = null; created = []; agreed = []; elsewhere = null;
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Object.assign(window, { renderMarkdown: (text: string) => `<p>${text}</p>`, MockHook: undefined, api: {
    get: vi.fn(read), getWith: vi.fn(read), post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string, body?: any) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (!path.includes('/attempts')) return {};
      if (path.endsWith('/write-lease')) return { lease_token: 'tok-1', expires_in_seconds: 60 };
      if (path.endsWith('/submit')) {
        own = null; other = { source: 'class', answered: 6, updated_at: null, closable: true, class_item: 'ci-2' };
        return { attempt_id: 'old', score: 1, max_score: 1, band_estimate: null, per_question: [{ q_num: 1, correct: true, user_answer: 'dog' }] };
      }
      created.push(path); agreed.push(body?.agreed_to_close);
      if (refusal) { const error = refusal; if ((error as any).once) refusal = null; throw error; }
      own = attempt('new', { answers: [] }); other = undefined;
      return { attempt_id: 'new' };
    }),
    patchWith: vi.fn(async () => ({})), putWith: vi.fn(async () => ({})),
  } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as any).__AVER_RUNTIME_CONFIG__; window.history.replaceState(null, '', '/'); });

const PAGES = {
  Listening: { path: '/listening/test/session?id=paper-a', Page: ListeningTestSession },
  Reading: { path: '/reading/exam/session?test_id=paper-a', Page: ReadingExamSession },
};
type Skill = keyof typeof PAGES;
const CLASS = '&class_item=ci-1';
async function openPage(skill: Skill, room: boolean, query = '') {
  Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'staging', examRoomSurfaces: room ? ['reading', 'listening'] : [] } });
  window.history.replaceState(null, '', `${PAGES[skill].path}${query}`);
  const { Page } = PAGES[skill];
  render(<Page />);
  return screen.findByRole('button', { name: /^(Start test|Start a new attempt)$/ });
}
/** Presses the button and answers the question, in the room's box or the old page's; returns its text. */
async function press(button: HTMLElement, room: boolean, answer: string | null) {
  const confirm = vi.fn((_text?: string) => answer !== null);
  Object.assign(window, { confirm });
  fireEvent.click(button);
  if (!room) return String(confirm.mock.calls[0]?.[0] ?? '');
  const box = await screen.findByRole('alertdialog');
  const text = box.textContent || '';
  fireEvent.click(within(box).getByRole('button', { name: answer ?? /Go back|Keep current attempt|Continue current attempt/ }));
  return text;
}
const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const started = () => waitFor(() => expect(created).toHaveLength(1));

const SELF = 'You have an unfinished attempt at this test in your own practice (25 questions answered). Starting the class work will close it, and it cannot be opened again.';
const both = (['Listening', 'Reading'] as Skill[]).flatMap((skill) => [[skill, true], [skill, false]] as Array<[Skill, boolean]>);

describe.each(both)('%s, room %s', (skill, room) => {
  it('own practice: going back starts nothing; confirming starts the class work once', async () => {
    other = { source: 'self', answered: 25, updated_at: null, closable: true };
    const button = await openPage(skill, room, CLASS);
    expect(await press(button, room, null)).toContain(SELF);
    await settled();
    expect(created).toEqual([]);
    expect(await press(button, room, 'Start class work')).toContain(SELF);
    await started();
    expect(created[0]).toContain('class_item=ci-1');
  });

  it('another class assignment is named as such', async () => {
    other = { source: 'class', answered: 1, updated_at: null, closable: true, class_item: 'ci-2' };
    const text = await press(await openPage(skill, room, CLASS), room, 'Start class work');
    expect(text).toContain('in another class assignment (1 question answered). Starting the class work will close it');
    await started();
  });

  it('a page outside an assignment talks about a new attempt', async () => {
    other = { source: 'class', answered: 3, updated_at: null, closable: true, class_item: 'ci-2' };
    const text = await press(await openPage(skill, room), room, 'Start a new attempt');
    expect(text).toContain('in a class assignment (3 questions answered). Starting a new attempt will close it');
    await started();
  });

  it.each([
    ['no field', undefined], ['nothing answered', { source: 'self', answered: 0, updated_at: null, closable: true }],
    ['a field this page does not know', { source: 'team', answered: 4, closable: true }],
  ])('%s: starts at once', async (_name, value) => {
    other = value;
    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    fireEvent.click(await openPage(skill, room, CLASS));
    await started();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('starting over class work from the library says that the new attempt will not count for it', async () => {
    own = attempt('old', { source: 'class' });
    const text = await press(await openPage(skill, room), room, null);
    expect(text).toContain('This is class work: a new attempt will not count for it.');
    await settled();
    expect(created).toEqual([]);
  });

  it('starting over inside the assignment, or over own practice, has no such note', async () => {
    own = attempt('old', { source: 'class' });
    expect(await press(await openPage(skill, room, CLASS), room, null)).not.toContain('class work');
    cleanup();
    own = attempt('old', { source: 'self' });
    expect(await press(await openPage(skill, room), room, null)).not.toContain('class work');
  });
});

const link = (name: string) => screen.getByRole('link', { name }).getAttribute('href');

describe.each([['room on', true], ['room off', false]])('Reading and a running mock exam (%s)', (_name, room) => {
  const sentence = 'This test is open in a mock exam. Finish the exam first, then start this work.';
  it('named by the field: no request is sent', async () => {
    other = { source: 'mock', answered: null, updated_at: null, closable: false };
    fireEvent.click(await openPage('Reading', room, CLASS));
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect([link('Go to mock exams'), link('← Back')]).toEqual(['/tests', '/course/assigned']);
    expect(created).toEqual([]);
  });
  it('refused by the server without the field: the same screen', async () => {
    refusal = Object.assign(new Error('refused'), { status: 409, detail: { reason: 'mock_attempt_open' } });
    fireEvent.click(await openPage('Reading', room, CLASS));
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect(link('Go to mock exams')).toBe('/tests');
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });
});

describe.each([['room on', true], ['room off', false]])('Listening and an attempt that cannot be closed here (%s)', (_name, room) => {
  it.each([
    ['self', undefined, 'in your own practice (25 questions answered). Submit or discard it first, then start the class work.', '/listening/test/session?id=paper-a'],
    ['class', 'ci-2', 'in another class assignment (25 questions answered). Submit it first, then start the class work.', '/listening/test/session?id=paper-a&class_item=ci-2'],
  ])('%s: says how to finish it and sends nothing', async (source, item, text, href) => {
    other = { source, answered: 25, updated_at: null, closable: false, class_item: item };
    fireEvent.click(await openPage('Listening', room, CLASS));
    expect(await screen.findByText(`You have an unfinished attempt at this test ${text}`)).toBeTruthy();
    expect([link('Open that attempt'), link('← Back')]).toEqual([href, '/course/assigned']);
    expect(created).toEqual([]);
  });

  it('it is checked before the attempt of this page is closed', async () => {
    own = attempt('old', { source: 'self', write_guarded: false });
    other = { source: 'class', answered: 2, updated_at: null, closable: false, class_item: 'ci-2' };
    fireEvent.click(await openPage('Listening', room));
    expect(await screen.findByText(/in a class assignment \(2 questions answered\)\. Submit it first, then start a new attempt\./)).toBeTruthy();
    expect(created).toEqual([]);
  });

  it('refused by the server while the page knew nothing: the reply of the next read names it', async () => {
    refusal = Object.assign(new Error('refused'), { status: 409, detail: { reason: 'attempt_guarded' } });
    const button = await openPage('Listening', room, CLASS);
    other = { source: 'class', answered: 4, updated_at: null, closable: false, class_item: 'ci-2' };
    fireEvent.click(button);
    expect(await screen.findByText(/in another class assignment \(4 questions answered\)\. Submit it first/)).toBeTruthy();
    expect(link('Open that attempt')).toBe('/listening/test/session?id=paper-a&class_item=ci-2');
  });

  it('refused, and the field is still absent: the attempt found without the assignment is named', async () => {
    refusal = Object.assign(new Error('refused'), { status: 409, detail: { reason: 'attempt_guarded' } });
    elsewhere = attempt('far', { source: 'class', write_guarded: true });
    fireEvent.click(await openPage('Listening', room, CLASS));
    expect(await screen.findByText(/in another class assignment \(1 question answered\)\. Submit it first/)).toBeTruthy();
    expect(link('Open that attempt')).toBe('/listening/test/session?id=paper-a');
  });
});

it('Listening: starting over names the second attempt that goes with the current one', async () => {
  own = attempt('old', { source: 'class' });
  other = { source: 'self', answered: 25, updated_at: null, closable: true };
  const text = await press(await openPage('Listening', true, CLASS), true, 'Start new attempt');
  expect(text).toContain('Your current attempt will be discarded. Starting again will also close your unfinished attempt in your own practice (25 questions answered).');
  await started();
});

it.each(['Listening', 'Reading'] as Skill[])('%s: "Làm lại đề này" stays on the start screen when another attempt would be closed', async (skill) => {
  own = attempt('old');
  await openPage(skill, false);
  fireEvent.click(screen.getByRole('button', { name: 'Resume test' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Submit( answers)?$/ }));
  const buttons = await screen.findAllByRole('button', { name: 'Submit answers' });
  fireEvent.click(buttons.at(-1)!);
  fireEvent.click(await screen.findByRole('button', { name: 'Làm lại đề này' }));
  const button = await screen.findByRole('button', { name: 'Start test' });
  expect(created).toEqual([]);
  expect(await press(button, false, 'yes')).toContain('in a class assignment (6 questions answered)');
  await started();
});

/** The server's own check at the start (HOLD on #4072): it refuses to close more than the learner agreed to. */
const closes = (...rows: Array<[string, number]>) => rows.map(([attempt_id, answered]) => ({ attempt_id, source: 'self', answered }));
const refuseOnce = (field: Record<string, unknown>) => Object.assign(new Error('refused'), {
  status: 409, once: true, detail: { reason: 'other_attempt_open', other_open_attempt: { updated_at: null, closable: true, ...field } },
});
const CHANGED = 'Nothing was started or closed. Your saved work is not what this page showed, so please check again.';

/** The question that opens by itself after a refusal, answered with `answer`; returns its text. */
async function asked(room: boolean, confirm: ReturnType<typeof vi.fn>, answer: string | RegExp) {
  if (!room) { await waitFor(() => expect(confirm).toHaveBeenCalled()); return String(confirm.mock.calls.at(-1)?.[0]); }
  await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain(CHANGED));
  const box = screen.getByRole('alertdialog');
  const text = box.textContent || '';
  fireEvent.click(within(box).getByRole('button', { name: answer }));
  return text;
}

describe.each(both)('%s, room %s: the server checks again', (skill, room) => {
  it('sends what the learner agreed to close', async () => {
    other = { source: 'self', answered: 25, updated_at: null, closable: true, closes: closes(['a', 25], ['b', 0]) };
    await press(await openPage(skill, room, CLASS), room, 'Start class work');
    await started();
    expect(agreed).toEqual([[{ attempt_id: 'a', answered: 25 }, { attempt_id: 'b', answered: 0 }]]);
  });

  it('the page could not read the attempt: an empty list is sent, the refusal asks, and going back closes nothing', async () => {
    refusal = refuseOnce({ source: 'self', answered: 25, closes: closes(['a', 25]) });
    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    fireEvent.click(await openPage(skill, room, CLASS));
    const text = await asked(room, confirm, 'Go back');
    expect(text).toContain(`${CHANGED} ${SELF}`);
    await settled();
    expect(agreed).toEqual([[]]);
    expect(screen.getByRole('button', { name: 'Start test' })).toBeTruthy();
  });

  it('confirming the second question starts, with the attempts it named', async () => {
    refusal = refuseOnce({ source: 'self', answered: 25, closes: closes(['a', 25]) });
    const confirm = vi.fn(() => true);
    Object.assign(window, { confirm });
    fireEvent.click(await openPage(skill, room, CLASS));
    await asked(room, confirm, 'Start class work');
    await waitFor(() => expect(created).toHaveLength(2));
    expect(agreed).toEqual([[], [{ attempt_id: 'a', answered: 25 }]]);
    await settled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a second refusal asks a second time', async () => {
    refusal = refuseOnce({ source: 'self', answered: 25, closes: closes(['a', 25]) });
    const confirm = vi.fn(() => true);
    Object.assign(window, { confirm });
    const button = await openPage(skill, room, CLASS);
    const send = (window as any).api.postWith; // a reply that takes time, as on a network
    (window as any).api.postWith = async (...args: unknown[]) => { await new Promise((r) => setTimeout(r, 20)); return send(...args); };
    fireEvent.click(button);
    if (!room) confirm.mockImplementationOnce(() => { refusal = refuseOnce({ source: 'self', answered: 26, closes: closes(['a', 26]) }); return true; });
    else {
      await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain('25 questions answered'));
      refusal = refuseOnce({ source: 'self', answered: 26, closes: closes(['a', 26]) });
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Start class work' }));
    }
    await waitFor(() => expect(created.length).toBeGreaterThanOrEqual(2));
    if (room) {
      await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain('26 questions answered'));
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Start class work' }));
    } else await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(created).toHaveLength(3));
    expect(agreed.at(-1)).toEqual([{ attempt_id: 'a', answered: 26 }]);
  });

  it('starting over: the other attempt is named by its own source, not by the attempt on this page', async () => {
    own = attempt('old', { source: 'class' });
    refusal = refuseOnce({ source: 'class', class_item: 'ci-1', answered: 5, closes: [
      { attempt_id: 'old', source: 'class', answered: 5 }, { attempt_id: 'b', source: 'self', answered: 2 }] });
    const button = await openPage(skill, room, CLASS);
    const confirm = vi.fn(() => true);
    Object.assign(window, { confirm });
    fireEvent.click(button);
    if (room) fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Start (a )?(new attempt|class work)$/ }));
    await waitFor(() => expect(created).toHaveLength(1));
    const text = await asked(room, confirm, /^Start (a )?(new attempt|class work)$/);
    expect(text).toContain('in your own practice (2 questions answered)');
    expect(text).not.toContain('another class assignment');
  });

  it('two attempts with answers are both named', async () => {
    other = { source: 'self', answered: 7, updated_at: null, closable: true, closes: closes(['a', 7], ['b', 3], ['c', 0]) };
    const text = await press(await openPage(skill, room, CLASS), room, 'Start class work');
    expect(text).toContain('You have 2 unfinished attempts at this test (10 questions answered). Starting the class work will close them, and they cannot be opened again.');
    await started();
  });

  it('starting over: answers added in another tab are shown before the attempt can be closed', async () => {
    own = attempt('old', { source: 'self', answers: [{ q_num: 1, user_answer: 'dog' }, { q_num: 2, user_answer: ' ' }] });
    refusal = refuseOnce({ source: 'self', answered: 2, closes: closes(['old', 2]) });
    const button = await openPage(skill, room);
    own = attempt('old', { source: 'self', answers: [{ q_num: 1, user_answer: 'dog' }, { q_num: 2, user_answer: 'cat' }] });
    const confirm = vi.fn(() => true);
    Object.assign(window, { confirm });
    fireEvent.click(button);
    if (room) fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Start (a )?new attempt$/ }));
    await waitFor(() => expect(created).toHaveLength(1));
    const text = await asked(room, confirm, /^Start (a )?new attempt$/);
    await waitFor(() => expect(created).toHaveLength(2));
    expect(text).toContain(CHANGED);
    expect(text).not.toContain('also close');
    expect(agreed).toEqual([[{ attempt_id: 'old', answered: 1 }], [{ attempt_id: 'old', answered: 2 }]]);
  });
});
