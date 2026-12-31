import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { AFTER_DEADLINE_MS, readLocalCopy } from '@/lib/exam-room/local-copy.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

const minute = 60_000;
const serverStart = Date.parse('2026-12-15T00:00:00Z');
const serverTime = serverStart + 10 * minute;
const serverNow = new Date(serverTime).toISOString();
const paper = {
  test_id: 'test-1', title: 'Reading Test', time_limit_minutes: 60, total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage', body_markdown: 'Passage text' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }],
};
const attempt = {
  attempt_id: 'attempt-1', started_at: new Date(serverStart).toISOString(),
  time_limit_minutes: 60, answers: [], renderer_affinity: 'next',
};

function setup(boot: () => unknown, startReply: object = {}) {
  const api = {
    getWith: vi.fn(async (url: string) => (url.split('?')[0].endsWith('/boot') ? boot() : {})),
    postWith: vi.fn(async (url: string) => (url.endsWith('/renderer-affinity')
      ? { renderer_affinity: 'next' }
      : { attempt_id: attempt.attempt_id, ...startReply })),
    patchWith: vi.fn().mockRejectedValue(Object.assign(new Error('Session expired'), { status: 401 })),
  };
  vi.stubGlobal('api', api);
  render(<ReadingExamSession />);
  return api;
}

function setupSlowBoot(attemptFields: Partial<typeof attempt> & { attempt_purpose?: string; mock_sitting_id?: string } = {}) {
  const deviceTime = serverTime + 61 * minute;
  vi.setSystemTime(deviceTime);
  let boots = 0;
  const api = setup(() => {
    if (++boots === 1) vi.setSystemTime(deviceTime + 6000);
    return {
      test: paper,
      in_progress: { ...attempt, ...attemptFields, server_now: new Date(serverTime + 6000).toISOString() },
    };
  });
  return { api, bootCalls: () => boots };
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Moving the time here means time passing, so both clocks move; a device clock that is changed is in reading-clock-jump.
  const start = Date.now();
  const monotonic = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => monotonic() + Date.now() - start);
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1');
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('renderMarkdown', (text: string) => `<p>${text}</p>`);
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'production', examRoomSurfaces: ['reading'] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

it('resumes and ticks at server time when the device is ten minutes slow', async () => {
  const deviceTime = serverTime - 10 * minute;
  vi.setSystemTime(deviceTime);
  setup(() => ({ test: paper, in_progress: { ...attempt, server_now: serverNow } }));
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  expect((await screen.findByRole('timer')).textContent).toBe('50:00');

  vi.setSystemTime(deviceTime + 1000);
  await waitFor(() => expect(screen.getByRole('timer').textContent).toBe('49:59'), { timeout: 2000 });
});

it('keeps the timer running and the device copy unexpired on a 61-minute-fast device', async () => {
  const deviceSkew = 61 * minute;
  vi.setSystemTime(serverTime + deviceSkew);
  const api = setup(() => ({ test: paper, in_progress: { ...attempt, server_now: serverNow } }));
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  expect((await screen.findByRole('timer')).textContent).toBe('50:00');
  await waitFor(() => expect(screen.getByLabelText('Answer 1').closest('fieldset')?.disabled).toBe(false));
  expect(api.postWith.mock.calls.some(([url]) => url.endsWith('/submit'))).toBe(false);

  fireEvent.change(screen.getByLabelText('Answer 1'), { target: { value: 'Jones' } });
  const scope = { surface: 'reading', ownerKey: 'learner-1', attemptKey: attempt.attempt_id };
  const expiresAt = serverStart + 60 * minute + AFTER_DEADLINE_MS + deviceSkew;
  await waitFor(() => expect(readLocalCopy(localStorage, scope)).toMatchObject({
    expiresAt, answers: { 1: { value: 'Jones' } },
  }));
  expect(readLocalCopy(localStorage, { ...scope, now: expiresAt - 1 })).not.toBeNull();
  expect(readLocalCopy(localStorage, { ...scope, now: expiresAt })).toBeNull();
});

it.each([{}, { server_now: 'garbage' }, { server_now: '0' }])('uses device time without a usable server timestamp (%j)', async (timestamp) => {
  vi.setSystemTime(serverTime + minute);
  setup(() => ({ test: paper, in_progress: { ...attempt, ...timestamp } }));
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  expect((await screen.findByRole('timer')).textContent).toBe('49:00');
});

it('ignores a skew under two seconds', async () => {
  vi.setSystemTime(serverTime + 1500);
  setup(() => ({ test: paper, in_progress: { ...attempt, server_now: serverNow } }));
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  expect((await screen.findByRole('timer')).textContent).toBe('49:59');
});

it('refreshes the clock through the Exam Room tab guard after a slow initial boot', async () => {
  const { api, bootCalls } = setupSlowBoot();
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  const answer = await screen.findByLabelText<HTMLInputElement>('Answer 1');
  await waitFor(() => expect(answer.readOnly).toBe(false));
  expect(answer.closest('fieldset')?.disabled).toBe(false);
  expect(bootCalls()).toBe(2);
  expect(screen.getByRole('timer').textContent).toBe('49:54');
  expect(api.postWith.mock.calls.some(([url]) => url.endsWith('/submit'))).toBe(false);
});

it('refreshes the clock before opening writes when the Exam Room tab guard is unsupported after a slow initial boot', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  const { api, bootCalls } = setupSlowBoot();
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  const answer = await screen.findByLabelText<HTMLInputElement>('Answer 1');
  await waitFor(() => expect(answer.readOnly).toBe(false));
  expect(answer.closest('fieldset')?.disabled).toBe(false);
  expect(bootCalls()).toBe(2);
  expect(screen.getByRole('timer').textContent).toBe('49:54');
  expect(api.postWith.mock.calls.some(([url]) => url.endsWith('/submit'))).toBe(false);
});

it('refreshes the clock on Resume test after a slow initial boot with Exam Room off', async () => {
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'production', examRoomSurfaces: [] });
  const { api, bootCalls } = setupSlowBoot();
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await waitFor(() => expect(screen.getByRole('timer').textContent).toBe('49:54'));
  expect(bootCalls()).toBe(2);
  expect(api.postWith.mock.calls.some(([url]) => url.endsWith('/submit'))).toBe(false);
});

it('resumes an embedded mock after a slow initial boot with only one boot read', async () => {
  window.history.replaceState(null, '', '/reading/exam/session?test_id=test-1&mock_embed=1&sitting_id=sit-1');
  const { api, bootCalls } = setupSlowBoot({ attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-1' });
  const answer = await screen.findByLabelText<HTMLInputElement>('Answer 1');
  expect(answer.readOnly).toBe(false);
  expect(bootCalls()).toBe(1);
  expect(api.postWith.mock.calls.some(([url]) => url.endsWith('/submit'))).toBe(false);
});

it('keeps automatic submit retries active inside server grace even when the device clock appears past grace', async () => {
  const overdueServerTime = serverStart + 61 * minute;
  const deviceSkew = 10 * minute;
  vi.setSystemTime(overdueServerTime + deviceSkew);
  let submits = 0;
  const api = {
    getWith: vi.fn(async (url: string) => {
      if (url.endsWith('/boot')) {
        return { test: paper, in_progress: { ...attempt, server_now: new Date(overdueServerTime).toISOString() } };
      }
      throw new Error('offline');
    }),
    postWith: vi.fn(async (url: string) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/submit')) {
        submits += 1;
        if (submits === 1) throw new Error('offline');
        return { attempt_id: attempt.attempt_id, status: 'submitted', raw_score: 1, total_questions: 1 };
      }
      return {};
    }),
    patchWith: vi.fn(),
  };
  vi.stubGlobal('api', api);
  render(<ReadingExamSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(submits).toBe(1));

  window.dispatchEvent(new Event('online'));
  await waitFor(() => expect(submits).toBe(2));
});

it.each(['test_id=test-1', 'share=share-1'])('keeps the start offset after a slow boot response (%s)', async (query) => {
  window.history.replaceState(null, '', `/reading/exam/session?${query}`);
  const deviceTime = serverTime - 10 * minute;
  vi.setSystemTime(deviceTime);
  let boots = 0;
  setup(() => {
    if (++boots === 1) return { test: paper, in_progress: null };
    vi.setSystemTime(deviceTime + 6000);
    return { test: paper, in_progress: { ...attempt, server_now: new Date(serverTime + 6000).toISOString() } };
  }, { server_now: serverNow, anon_id: 'share-capability' });
  fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
  expect((await screen.findByRole('timer')).textContent).toBe('49:54');
});

it('keeps inputs read-only and sends zero answer PATCHes when slow-boot calibration refresh finds the attempt closed', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.setSystemTime(serverTime);
  let boots = 0;
  const api = setup(() => {
    if (++boots > 1) return { test: paper, in_progress: null };
    vi.setSystemTime(serverTime + 6000);
    return { test: paper, in_progress: { ...attempt, server_now: new Date(serverTime + 6000).toISOString() } };
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  const input = await screen.findByLabelText<HTMLInputElement>('Answer 1');
  await waitFor(() => expect(boots).toBe(2));
  expect(input.readOnly).toBe(true);
  fireEvent.change(input, { target: { value: 'Unsaveable' } });
  expect(api.patchWith).not.toHaveBeenCalled();
});

it('keeps writes locked with zero PATCH or submit POST when slow-boot calibration fails without BroadcastChannel, and recovers on Try again', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  const deviceTime = serverTime + 61 * minute;
  vi.setSystemTime(deviceTime);
  let boots = 0;
  const api = setup(() => {
    const call = ++boots;
    if (call === 1) {
      vi.setSystemTime(deviceTime + 6000);
      return {
        test: paper,
        in_progress: { ...attempt, server_now: new Date(serverTime + 6000).toISOString() },
      };
    }
    if (call === 2) {
      throw new Error('network outage');
    }
    return {
      test: paper,
      in_progress: { ...attempt, server_now: new Date(serverTime + 6000).toISOString() },
    };
  });
  api.patchWith.mockResolvedValue({ ok: true });

  fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  const input = await screen.findByLabelText<HTMLInputElement>('Answer 1');
  const retryBtn = await screen.findByRole('button', { name: 'Try again' });
  expect(boots).toBe(2);
  expect(input.readOnly).toBe(true);
  expect(screen.getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(true);

  fireEvent.change(input, { target: { value: 'Locked edit' } });
  expect(api.patchWith).not.toHaveBeenCalled();
  expect(api.postWith.mock.calls.some(([url]) => url.endsWith('/submit'))).toBe(false);

  // Clicking Try again re-runs calibration, restores server countdown, and unlocks writes cleanly.
  fireEvent.click(retryBtn);
  await waitFor(() => expect(input.readOnly).toBe(false));
  expect(boots).toBe(3);
  expect(screen.getByRole('timer').textContent).toBe('49:54');
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Submit' }).hasAttribute('disabled')).toBe(false);
  expect(api.postWith.mock.calls.some(([url]) => url.endsWith('/submit'))).toBe(false);

  fireEvent.change(input, { target: { value: 'Recovered' } });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
});
