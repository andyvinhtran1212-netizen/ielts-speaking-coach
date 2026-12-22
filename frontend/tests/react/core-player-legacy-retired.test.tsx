// D-442 CORE-PLAYER-LEGACY-RETIRED-GUARD-1: an attempt the server pinned to a
// removed legacy page must not be sent there (the old URL maps back to the
// Next player, so it reloaded forever). The player shows the shared notice
// with "Về danh sách bài", logs once, and never calls location.replace.
// Real players; only transport, auth and navigation are synthetic.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningDictationSession } from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { CORE_PLAYER_RETIRED_MESSAGE } from '@/components/core-player-retired-notice';
import { CORE_PLAYER_AFFINITY_POLICY, corePlayerRouteRetired, corePlayerUrl, validateCorePlayerAffinityPolicy } from '@/lib/core-player-affinity.mjs';

const route = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => route.params, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: '00000000-0000-4000-8000-000000000456', email: 'learner@example.test' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

let replace: ReturnType<typeof vi.fn>;
let reportError: ReturnType<typeof vi.fn>;

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  replace = vi.fn();
  reportError = vi.fn();
  vi.stubGlobal('location', { ...window.location, replace, assign: vi.fn(), reload: vi.fn() });
  (window as any).aver = { reportError };
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).aver;
  delete (window as any).api;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

function expectRetiredNotice(surface: string, attemptId: string) {
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toContain(CORE_PLAYER_RETIRED_MESSAGE);
  expect(screen.getByRole('link', { name: 'Về danh sách bài' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Bắt đầu lượt mới|Start a new attempt/ })).toBeNull();
  expect(replace).not.toHaveBeenCalled();
  expect(reportError).toHaveBeenCalledTimes(1);
  const [, extra] = reportError.mock.calls[0];
  expect(extra).toEqual({ type: 'core_player_legacy_retired', surface, attempt_id: attemptId });
}

describe('policy', () => {
  it('marks every legacy path retired and stays valid; Next stays admitted and ready', () => {
    expect(validateCorePlayerAffinityPolicy()).toEqual([]);
    for (const [surface, config] of Object.entries(CORE_PLAYER_AFFINITY_POLICY.surfaces) as Array<[string, any]>) {
      expect(corePlayerRouteRetired(surface, 'legacy')).toBe(true);
      expect(corePlayerRouteRetired(surface, 'next')).toBe(false);
      expect(config.legacy.route_ready).toBe(true);
      expect(config.admit_new).toBe('next');
    }
  });

  it('rejects a non-boolean retired flag', () => {
    const surfaces = { ...CORE_PLAYER_AFFINITY_POLICY.surfaces, speaking: { ...CORE_PLAYER_AFFINITY_POLICY.surfaces.speaking, legacy: { path: '/pages/practice.html', route_ready: true, retired: 'yes' } } };
    expect(validateCorePlayerAffinityPolicy({ ...CORE_PLAYER_AFFINITY_POLICY, surfaces })).toContain('speaking:legacy-retired-invalid');
    expect(corePlayerUrl('speaking', 'legacy', { session_id: 's1' })).toBe('/pages/practice.html?session_id=s1');
  });
});

describe('Listening test player', () => {
  const testData = {
    id: 'paper-a', title: 'Retired Test', test_type: 'full', audio_url: 'https://fixture.test/a.wav', audio_duration_seconds: 1800,
    sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'e', exercise_type: 'dictation_gap_fill', payload: {
      questions: [{ q_num: 1, prompt: 'Prompt 1' }], template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
    } }] }],
  };
  const attempt = { attempt_id: 'attempt-legacy', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'legacy', attempt_purpose: 'test' };
  function mount(affinity: 'legacy' | 'next') {
    window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
    // The player reads window.location.search; the stub was taken before the URL changed.
    vi.stubGlobal('location', { ...window.location, pathname: '/listening/test/session', search: '?id=paper-a', replace, assign: vi.fn(), reload: vi.fn() });
    Object.defineProperty(window, 'api', { configurable: true, value: {
      get: vi.fn(async (path: string) => (path.includes('/in-progress') ? { attempt } : testData)),
      getWith: vi.fn(async (path: string) => (path.endsWith('/review-flags') ? { attempt_id: attempt.attempt_id, protocol: 'question-cas-v1', review_flags: [] } : { attempt })),
      post: vi.fn(async () => ({ renderer_affinity: affinity })),
      postWith: vi.fn(async (path: string) => { if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 }); return { ok: true }; }),
      patchWith: vi.fn(async () => ({ ok: true })), putWith: vi.fn(async () => ({ ok: true })),
    } });
    render(<ListeningTestSession />);
  }

  it('a legacy-pinned attempt shows the notice and never navigates', async () => {
    mount('legacy');
    await screen.findByText(CORE_PLAYER_RETIRED_MESSAGE);
    expectRetiredNotice('listening_test', 'attempt-legacy');
  });

  it('a Next attempt opens as before', async () => {
    mount('next');
    expect(await screen.findByRole('button', { name: 'Resume test' })).toBeTruthy();
    expect(screen.queryByText(CORE_PLAYER_RETIRED_MESSAGE)).toBeNull();
    expect(replace).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });
});

describe('Dictation player', () => {
  const TEST = '00000000-0000-4000-8000-000000000101';
  const ATTEMPT = '00000000-0000-4000-8000-000000000201';
  function mount(affinity: 'legacy' | 'next') {
    route.params = new URLSearchParams(`test_id=${TEST}&section=1`);
    window.history.replaceState(null, '', `/listening/dictation/session?${route.params}`);
    vi.stubGlobal('crypto', { randomUUID: () => '550e8400-e29b-41d4-a716-000000000001' });
    Object.defineProperty(window, 'api', { configurable: true, value: {
      get: vi.fn(async (path: string) => {
        if (path.includes('/attempts/in-progress')) return { attempt: {
          attempt_id: ATTEMPT, test_id: TEST, section_num: 1, status: 'in_progress', renderer_affinity: affinity,
          started_at: new Date().toISOString(), units: [{ text: 'A short sentence.' }], answers: [], grading_version: 'legacy-whitespace-v1',
        } };
        if (path === `/api/listening/tests/${TEST}/dictation`) return { id: TEST, title: 'Dictation', audio_url: '/a.wav', sections: [{ section_num: 1, title: 'Section 1', sentences: ['A short sentence.'] }] };
        throw new Error(`Unexpected GET ${path}`);
      }),
      post: vi.fn(async () => ({ attempt_id: ATTEMPT, renderer_affinity: affinity })),
      postWith: vi.fn(async () => ({})),
    } });
    render(<ListeningDictationSession />);
  }

  it('a legacy-pinned attempt shows the notice and never navigates', async () => {
    mount('legacy');
    await screen.findByText(CORE_PLAYER_RETIRED_MESSAGE);
    expectRetiredNotice('listening_dictation', ATTEMPT);
  });

  it('a Next attempt opens as before', async () => {
    mount('next');
    expect(await screen.findByLabelText('Câu trả lời câu 1')).toBeTruthy();
    expect(screen.queryByText(CORE_PLAYER_RETIRED_MESSAGE)).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it('a same-component query change from a retired attempt to a Next one clears the notice', async () => {
    const OTHER = '00000000-0000-4000-8000-000000000102';
    const OTHER_ATTEMPT = '00000000-0000-4000-8000-000000000202';
    const affinityFor = (testId: string) => (testId === TEST ? 'legacy' : 'next');
    route.params = new URLSearchParams(`test_id=${TEST}&section=1`);
    window.history.replaceState(null, '', `/listening/dictation/session?${route.params}`);
    vi.stubGlobal('crypto', { randomUUID: () => '550e8400-e29b-41d4-a716-000000000001' });
    Object.defineProperty(window, 'api', { configurable: true, value: {
      get: vi.fn(async (path: string) => {
        const testId = path.includes(OTHER) ? OTHER : TEST;
        if (path.includes('/attempts/in-progress')) return { attempt: {
          attempt_id: testId === TEST ? ATTEMPT : OTHER_ATTEMPT, test_id: testId, section_num: 1, status: 'in_progress', renderer_affinity: affinityFor(testId),
          started_at: new Date().toISOString(), units: [{ text: 'A short sentence.' }], answers: [], grading_version: 'legacy-whitespace-v1',
        } };
        if (path === `/api/listening/tests/${testId}/dictation`) return { id: testId, title: 'Dictation', audio_url: '/a.wav', sections: [{ section_num: 1, title: 'Section 1', sentences: ['A short sentence.'] }] };
        throw new Error(`Unexpected GET ${path}`);
      }),
      post: vi.fn(async (path: string) => (path.includes(OTHER_ATTEMPT)
        ? { attempt_id: OTHER_ATTEMPT, renderer_affinity: 'next' }
        : { attempt_id: ATTEMPT, renderer_affinity: 'legacy' })),
      postWith: vi.fn(async () => ({})),
    } });
    const view = render(<ListeningDictationSession />);
    await screen.findByText(CORE_PLAYER_RETIRED_MESSAGE);
    route.params = new URLSearchParams(`test_id=${OTHER}&section=1`);
    window.history.replaceState(null, '', `/listening/dictation/session?${route.params}`);
    view.rerender(<ListeningDictationSession />);
    expect(await screen.findByLabelText('Câu trả lời câu 1')).toBeTruthy();
    expect(screen.queryByText(CORE_PLAYER_RETIRED_MESSAGE)).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('Reading exam player', () => {
  const paper = {
    test_id: 'test-1', title: 'Reading Test', time_limit_minutes: 60, total_questions: 1,
    passages: [{ passage_order: 1, title: 'Passage', body_markdown: 'Passage text' }],
    questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }],
  };
  function mount(affinity: 'legacy' | 'next') {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1');
    const inProgress = { attempt_id: 'attempt-r', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: affinity, server_now: new Date().toISOString() };
    vi.stubGlobal('api', {
      getWith: vi.fn(async (url: string) => (url.split('?')[0].endsWith('/boot') ? { test: paper, in_progress: inProgress } : {})),
      postWith: vi.fn(async (url: string) => (url.endsWith('/renderer-affinity') ? { renderer_affinity: affinity } : { attempt_id: 'attempt-r' })),
      patchWith: vi.fn(async () => ({})),
    });
    render(<ReadingExamSession />);
  }

  it('a legacy-pinned attempt shows the notice and never navigates', async () => {
    mount('legacy');
    await screen.findByText(CORE_PLAYER_RETIRED_MESSAGE);
    expectRetiredNotice('reading_exam', 'attempt-r');
  });

  it('a Next attempt opens as before', async () => {
    mount('next');
    await waitFor(() => expect(document.body.textContent).toMatch(/Reading Test|Resume|Tiếp tục/));
    expect(screen.queryByText(CORE_PLAYER_RETIRED_MESSAGE)).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });
});
