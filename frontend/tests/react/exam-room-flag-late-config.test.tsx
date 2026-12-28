// ROOM-FLAG-READ-RACE-1: a page can mount before /js/runtime-config.js has run.
// It waits for the config and only then picks the room, once per page load.
// `whenGlobalReady` is the real one here.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningSourceDay } from '@/app/(authed-listening)/listening/ielts/80-days/[day]/source-day';
import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';
import { useExamRoomFlag } from '@/lib/exam-room/use-exam-room-flag';

vi.mock('client-only', () => ({}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
const user = vi.hoisted(() => ({ id: 'learner-a', email: 'learner@example.test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user }) }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

const win = window as any;
const ID = '11111111-1111-4111-8111-111111111111';
const ALL = ['reading', 'listening', 'listening-practice', 'drill'];

/** What the script chain does: the script sets the global, then the event goes out. */
function configArrives(surfaces: string[]) {
  win.__AVER_RUNTIME_CONFIG__ = Object.freeze({ environment: 'production', examRoomSurfaces: surfaces });
  window.dispatchEvent(new Event('aver:runtime-config-ready'));
}

const questions = [{ q_num: 1, source_item_id: 'item-1', prompt: 'Mai rủ ai?', response_type: 'single_choice', options: { A: 'Cả hai', B: 'Ben' } }];
const form = { scoring_policy: 'report_only', title: 'Bài luyện 1', programme_id: 'general-listening-practice', listening_lesson_id: 'lesson-1', replay_policy: 'allowed', audio_url: '/audio.wav', sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions } }] }] };
const dayData = { day: 5, title: 'Ngày 5', manifest_sha256: 'm1', source_position_count: 1, source_only_count: 0, partial_data: false, vocabulary_groups: [], supplemental_questions: [], blocks: [], parts: [{ part_id: 'p1', source_label: 'Part 1', source_position_count: 1, form: { id: 'f1' } }] };

beforeEach(() => {
  delete win.__AVER_RUNTIME_CONFIG__;
  localStorage.clear();
  sessionStorage.clear();
  const proto = HTMLDialogElement.prototype as any;
  proto.showModal = function () { this.setAttribute('open', ''); };
  proto.close = function () { this.removeAttribute('open'); };
  for (const name of ['play', 'pause', 'load'] as const) vi.spyOn(HTMLMediaElement.prototype, name).mockImplementation((() => Promise.resolve()) as any);
  const down = Object.assign(new Error('down'), { status: 500 });
  const read = vi.fn(async (url: string) => {
    if (url.includes('/source-collections/80-days/days/')) return dayData;
    if (url.endsWith('/guided-state')) return { attempt_id: 'attempt-1', items: [] };
    if (url === '/api/listening/tests/attempts/attempt-1') return { attempt_id: 'attempt-1', status: 'in_progress', answers: [] };
    if (/programmes|listening\/tests\/(f1|FORM)/.test(url)) return form;
    throw down;
  });
  const post = vi.fn(async (url: string) => {
    if (/f1|FORM|attempt-1/.test(url)) return { attempt_id: 'attempt-1', answers: [] };
    throw down;
  });
  Object.assign(window, {
    api: { base: 'https://synthetic.invalid', get: read, getWith: read, post, postWith: post, patchWith: vi.fn(async () => ({})) },
    getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't', user } } }) } }),
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); delete win.api; delete win.getSupabase; });

describe('useExamRoomFlag', () => {
  let seen: Array<boolean | null>;
  function Probe({ surface = 'reading' }: { surface?: string }) {
    const flag = useExamRoomFlag(surface);
    seen.push(flag);
    return <output>{String(flag)}</output>;
  }
  beforeEach(() => { seen = []; });

  it('is unknown, never off, until the config arrives', async () => {
    render(<Probe />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
    expect(new Set(seen)).toEqual(new Set([null]));
    act(() => configArrives(ALL));
    expect(screen.getByRole('status').textContent).toBe('true');
    expect(seen).not.toContain(false);
  });

  it('sees the config without the event (the event went out before the page mounted)', async () => {
    render(<Probe />);
    win.__AVER_RUNTIME_CONFIG__ = { environment: 'production', examRoomSurfaces: ALL };
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('true'));
  });

  it('is off when the late config does not name the surface', () => {
    render(<Probe />);
    act(() => configArrives(['listening']));
    expect(screen.getByRole('status').textContent).toBe('false');
  });

  it('with the config already there, the first committed frame has the answer', () => {
    configArrives(ALL);
    const { container } = render(<Probe />);
    expect(container.textContent).toBe('true');
  });

  it('hydrates the server frame (unknown) even when the config is already there', async () => {
    configArrives(ALL);
    const host = document.createElement('div');
    host.innerHTML = renderToString(<Probe />);
    expect(host.textContent).toBe('null');
    const recovered = vi.fn();
    let root!: ReturnType<typeof hydrateRoot>;
    await act(async () => { root = hydrateRoot(host, <Probe />, { onRecoverableError: recovered }); });
    expect(host.textContent).toBe('true');
    expect(recovered).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it('a config that failed to load counts as off at once', () => {
    render(<Probe />);
    act(() => { window.dispatchEvent(new CustomEvent('aver:runtime-config-failed')); });
    expect(screen.getByRole('status').textContent).toBe('false');
  });

  it('a config that never settles counts as off after 10 seconds, not before', async () => {
    vi.useFakeTimers();
    render(<Probe />);
    await act(async () => { await vi.advanceTimersByTimeAsync(9900); });
    expect(screen.getByRole('status').textContent).toBe('null');
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByRole('status').textContent).toBe('false');
  });

  it('keeps its answer when the config changes later', () => {
    configArrives([]);
    const view = render(<Probe />);
    act(() => configArrives(ALL));
    view.rerender(<Probe />);
    expect(screen.getByRole('status').textContent).toBe('false');
  });
});

// The room frame carries the v2 root class; the old players never do.
const PAGES: Array<[string, string, () => ReactNode]> = [
  ['Reading', `/reading/exam/session?test_id=${ID}`, () => <ReadingExamSession />],
  ['Listening', `/listening/test/session?id=${ID}`, () => <ListeningTestSession />],
  ['quiz', `/quiz?bank=${ID}`, () => <QuizPlayer />],
  ['flashcards', '/vocabulary/flashcards/study?stack=auto:due', () => <FlashcardStudyPlayer />],
  ['flashcards with a broken link', '/vocabulary/flashcards/study', () => <FlashcardStudyPlayer />],
  ['Listening practice form', '/listening/programmes/form/FORM', () => <ProgrammeFormRunner testId="FORM" />],
  ['80-day lesson', '/listening/ielts/80-days/5', () => <ListeningSourceDay day={5} />],
];
const roomFrame = () => document.querySelector('.av2-root');
const settle = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

describe.each(PAGES)('%s, config later than the page', (_name, url, page) => {
  beforeEach(() => { window.history.replaceState(null, '', url); });

  it('opens the new room when it is on', async () => {
    render(page());
    await settle(150);
    act(() => configArrives(ALL));
    await waitFor(() => expect(roomFrame()).toBeTruthy(), { timeout: 3000 });
  });

  it('opens the old page when it is off', async () => {
    render(page());
    await settle(150);
    const waiting = document.body.textContent;
    act(() => configArrives([]));
    await waitFor(() => expect(document.body.textContent).not.toBe(waiting), { timeout: 3000 });
    await settle(150);
    expect(roomFrame()).toBeNull();
  });
});

it('a wrong link leaves at once, before the config arrives', () => {
  const replace = vi.fn();
  vi.stubGlobal('location', { ...window.location, pathname: '/reading/exam/session', search: '', replace, assign: replace });
  render(<ReadingExamSession />);
  render(<ListeningTestSession />);
  expect(replace.mock.calls.map(([to]) => String(to).split('?')[0])).toEqual(['/reading/test', '/listening']);
});

it('the 80-day frame and the practice runner inside it agree on the room', async () => {
  window.history.replaceState(null, '', '/listening/ielts/80-days/5');
  const { container } = render(<ListeningSourceDay day={5} />);
  await settle(150);
  act(() => configArrives(ALL));
  await waitFor(() => expect(roomFrame()).toBeTruthy(), { timeout: 3000 });
  expect(container.querySelector('main')!.classList.contains('source-shell')).toBe(false);
});
