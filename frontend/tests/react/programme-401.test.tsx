import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'account-a' } as { id: string } | null }));
const route = vi.hoisted(() => ({ params: new URLSearchParams('from=general&filter=in_progress') }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({ useSearchParams: () => route.params }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const navigate = vi.fn();
const redirect = vi.fn();
let written = false;

function attemptId(test: string, user = auth.user?.id) {
  return `attempt-${user}-${test}`;
}

function payload(test: string) {
  const question = {
    q_num: 1,
    source_item_id: `source-${test}`,
    prompt: `${test}_PROMPT`,
    response_type: written ? 'short_answer' : 'single_choice',
    options: written ? {} : { A: `${test}_OPTION_A`, B: `${test}_OPTION_B` },
  };
  return {
    title: `${test}_TITLE`,
    scoring_policy: 'report_only',
    programme_id: 'general-listening-practice',
    listening_lesson_id: `${test}_LESSON`,
    replay_policy: 'allowed',
    audio_url: `/${test}.mp3`,
    audio_granularity: 'question',
    sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions: [question] } }] }],
  };
}

function item(test: string) {
  return {
    q_num: 1,
    source_item_id: `source-${test}`,
    first_answer: 'A',
    state: 'unscored',
    correct: null,
    expected: [],
    reference_answers: [],
    required_facts: [],
    optional_facts: [],
    self_review_rationale: `${test}_PRIVATE_FEEDBACK`,
    audio_window: { start: 2, end: 4 },
    explanation: { answer: `${test}_PRIVATE_REFERENCE`, why_vi: `${test}_PRIVATE_WHY`, evidence: [] },
  };
}

function installAPI() {
  Object.assign(window, {
    api: {
      postWith: vi.fn(async (url: string) => (
        url.endsWith('/reveal')
          ? { items: [item('OLD')] }
          : url.endsWith('/playback-started')
            ? { accepted: true }
            : {
              attempt_id: attemptId(url.match(/tests\/([^/]+)\/attempts/)?.[1] || 'UNKNOWN'),
              answers: [],
            }
      )),
      getWith: vi.fn(async (url: string) => (
        url.endsWith('/guided-state')
          ? { assisted: false, items: [] }
          : url.includes('/attempts/')
            ? { attempt_id: attemptId('OLD'), status: 'in_progress', answers: [] }
            : payload(url.match(/tests\/([^/?]+)/)?.[1] || 'UNKNOWN')
      )),
      patchWith: vi.fn(async () => ({})),
    },
  });
}

function unauthorizedError(message = 'Unauthorized') {
  return Object.assign(new Error(message), { status: 401 });
}

function storedDraftValues(): string[] {
  return Object.keys(localStorage).map((k) => localStorage.getItem(k) || '');
}

async function ready(test = 'OLD') {
  await screen.findByRole('heading', { name: `${test}_TITLE` });
}

beforeEach(() => {
  auth.status = 'signed-in';
  auth.user = { id: 'account-a' };
  route.params = new URLSearchParams('from=general&filter=in_progress');
  written = false;
  navigate.mockReset();
  redirect.mockReset();
  localStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const actualWindow = window;
  vi.stubGlobal('window', new Proxy(actualWindow, {
    get(target, key) {
      if (key === 'location') return { assign: navigate, replace: redirect };
      return Reflect.get(target, key, target);
    },
  }));
  installAPI();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shows Vietnamese expired-session copy when opening the lesson returns 401', async () => {
  window.api.postWith = vi.fn(async () => { throw unauthorizedError('Unauthorized'); }) as any;
  render(<ProgrammeFormRunner testId="OLD" />);
  await screen.findByText('Phiên đăng nhập đã hết hạn. Đăng nhập lại để mở bài.');
  expect(screen.queryByText('Unauthorized')).toBeNull();
  const postCalls = (window.api.postWith as ReturnType<typeof vi.fn>).mock.calls;
  expect(postCalls[0][3]).toEqual(expect.objectContaining({ rejectUnauthorized: true }));
});

it('keeps local draft and never announces saved or submits on 401 save in the legacy room', async () => {
  written = true;
  render(<ProgrammeFormRunner testId="OLD" />);
  await ready();

  const basePost = window.api.postWith;
  window.api.patchWith = vi.fn(async () => { throw unauthorizedError(); }) as any;
  window.api.postWith = vi.fn(async (url: string, body: unknown, hdrs: unknown, opts: unknown) => (
    url.endsWith('/submit') ? Promise.reject(unauthorizedError()) : (basePost as any)(url, body, hdrs, opts)
  )) as any;

  const input = document.querySelector('.programme-question input, .programme-question textarea, main input, main textarea') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'my answer' } });

  await waitFor(() => {
    expect((window.api.patchWith as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(1);
  }, { timeout: 3000 });

  const patchOpts = (window.api.patchWith as ReturnType<typeof vi.fn>).mock.calls[0][3];
  expect(patchOpts).toEqual(expect.objectContaining({ rejectUnauthorized: true }));
  expect(patchOpts?.noRedirect).toBeUndefined();

  // Save failed: never announce "Đã lưu", keep the typed answer in localStorage.
  expect(screen.getByText(/Có câu chưa lưu được/)).toBeTruthy();
  expect(screen.queryByText(/Đã lưu/)).toBeNull();
  expect(storedDraftValues().some((v) => v.includes('my answer'))).toBe(true);

  // Clicking submit while save fails with 401 never posts /submit, never navigates, keeps draft.
  const submitBtn = screen.getByRole('button', { name: 'Hoàn thành và xem lại' });
  fireEvent.click(submitBtn);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const submitCalls = (window.api.postWith as ReturnType<typeof vi.fn>).mock.calls
    .filter(([u]: [string]) => u.endsWith('/submit'));
  expect(submitCalls.length).toBe(0);
  expect(navigate).not.toHaveBeenCalled();
  expect(redirect).not.toHaveBeenCalled();
  expect(storedDraftValues().some((v) => v.includes('my answer'))).toBe(true);

  // Reads stay unchanged (no rejectUnauthorized).
  for (const call of (window.api.getWith as ReturnType<typeof vi.fn>).mock.calls) {
    expect(call[2]?.rejectUnauthorized).toBeUndefined();
  }
});

it('keeps local draft and does not navigate when submit itself returns 401 in the legacy room', async () => {
  written = true;
  render(<ProgrammeFormRunner testId="OLD" />);
  await ready();

  const basePost = window.api.postWith;
  window.api.postWith = vi.fn(async (url: string, body: unknown, hdrs: unknown, opts: unknown) => (
    url.endsWith('/submit') ? Promise.reject(unauthorizedError()) : (basePost as any)(url, body, hdrs, opts)
  )) as any;

  const input = document.querySelector('.programme-question input, .programme-question textarea, main input, main textarea') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'submit 401 answer' } });
  await waitFor(() => {
    expect((window.api.patchWith as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(1);
  }, { timeout: 3000 });

  const submitBtn = screen.getByRole('button', { name: 'Hoàn thành và xem lại' });
  fireEvent.click(submitBtn);
  await waitFor(() => {
    const submitCalls = (window.api.postWith as ReturnType<typeof vi.fn>).mock.calls
      .filter(([u]: [string]) => u.endsWith('/submit'));
    expect(submitCalls.length).toBe(1);
    expect(submitCalls[0][3]).toEqual(expect.objectContaining({ rejectUnauthorized: true }));
  }, { timeout: 3000 });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(navigate).not.toHaveBeenCalled();
  expect(redirect).not.toHaveBeenCalled();
});

it('passes rejectUnauthorized on reveal in the legacy room', async () => {
  written = true;
  render(<ProgrammeFormRunner testId="OLD" />);
  await ready();

  const input = document.querySelector('.programme-question input, .programme-question textarea, main input, main textarea') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'answer before reveal' } });

  const revealBtn = screen.getByRole('button', { name: 'Đối chiếu câu này' });
  fireEvent.click(revealBtn);
  await waitFor(() => {
    const revealCalls = (window.api.postWith as ReturnType<typeof vi.fn>).mock.calls
      .filter(([u]: [string]) => u.endsWith('/reveal'));
    expect(revealCalls.length).toBe(1);
    expect(revealCalls[0][3]).toEqual(expect.objectContaining({ rejectUnauthorized: true }));
  }, { timeout: 3000 });
});

it('re-sends the kept local draft after signing back in and clears it once confirmed', async () => {
  written = true;
  const first = render(<ProgrammeFormRunner testId="OLD" />);
  await ready();

  window.api.patchWith = vi.fn(async () => { throw unauthorizedError(); }) as any;
  const input = document.querySelector('.programme-question input, .programme-question textarea, main input, main textarea') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'saved after login' } });

  await waitFor(() => {
    expect((window.api.patchWith as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(1);
  }, { timeout: 3000 });
  expect(storedDraftValues().some((v) => v.includes('saved after login'))).toBe(true);

  first.unmount();
  installAPI();
  render(<ProgrammeFormRunner testId="OLD" />);
  await ready();

  await waitFor(() => {
    const calls = (window.api.patchWith as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.some(([, body]: [string, { user_answer?: string }]) => body?.user_answer === 'saved after login')).toBe(true);
  }, { timeout: 3000 });
  await waitFor(() => {
    expect(storedDraftValues().some((v) => v.includes('saved after login'))).toBe(false);
  });
});
