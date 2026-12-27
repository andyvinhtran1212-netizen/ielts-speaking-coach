import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'synthetic-owner' } }) }));

let get: ReturnType<typeof vi.fn>;
let getWith: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
let postWith: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;
let patchWith: ReturnType<typeof vi.fn>;
const paper = { id: 'synthetic-kc', title: 'Contact check', test_type: 'mini', audio_url: 'https://audio.fixture.test/contact.wav',
  sections: [{ section_num: 1, exercises: [{ id: 'kc-ex', exercise_type: 'dictation', payload: {
    template_kind: 'keep_change', variant: 'keep_change',
    questions: [{ q_num: 1, printed_value: 'Cedar Avenue.' }, { q_num: 2, printed_value: 'Northfield ZX4 8QP' }],
    answers: [{ q_num: 2, answer: 'PRIVATE_CORRECTION' }], solutions: { 2: { why_correct: 'PRIVATE_RATIONALE' } },
  } }] }] };

beforeEach(() => {
  get = vi.fn(); getWith = vi.fn(); post = vi.fn(); postWith = vi.fn(); patch = vi.fn(); patchWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post, postWith, patch, patchWith } });
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); delete (window as any).__AVER_RUNTIME_CONFIG__; window.history.replaceState(null, '', '/'); });

it('shows printed values, requires correction for CHANGE and clears/disables text for KEEP', async () => {
  window.history.replaceState(null, '', '/listening/test/session?id=synthetic-kc&admin_preview=1');
  get.mockResolvedValue(paper);
  const view = render(<ListeningTestSession />);
  const input = await screen.findByRole('textbox', { name: 'Corrected value — Question 2' }) as HTMLInputElement;
  expect(input.disabled).toBe(true);
  expect(screen.getByRole('group', { name: /2 Northfield ZX4 8QP/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'CHANGE — Question 2' }));
  expect(input.disabled).toBe(false); expect(input.required).toBe(true);
  fireEvent.change(input, { target: { value: 'Westfield ' } });
  expect(input.value).toBe('Westfield ');
  fireEvent.change(input, { target: { value: 'Westfield ZX4 9QP' } });
  expect(input.value).toBe('Westfield ZX4 9QP');
  fireEvent.click(screen.getByRole('radio', { name: 'KEEP — Question 2' }));
  expect(input.value).toBe(''); expect(input.disabled).toBe(true); expect(input.required).toBe(false);
  fireEvent.click(screen.getByRole('radio', { name: 'CHANGE — Question 2' }));
  expect(input.value).toBe('');
  expect(view.container.textContent).not.toContain('PRIVATE_CORRECTION');
  expect(view.container.textContent).not.toContain('PRIVATE_RATIONALE');
  expect(post).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled();
});

it('reviews printed values, chosen answer, expected text and Vietnamese explanation with canonical verdict', async () => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=synthetic-kc');
  getWith.mockResolvedValue({ attempt_id: 'synthetic-kc', status: 'submitted', title: 'Contact check', score: 0, max_score: 1,
    sections: [{ section_num: 1, title: 'Part 1', transcript: '' }], review: [{ q_num: 2, question_type: 'keep_change', correct: false,
      printed_value: 'Northfield ZX4 8QP', user_answer: 'CHANGE: 8QP', expected: 'Westfield ZX4 9QP',
      solution: { why_correct: 'Người nói sửa mã bưu điện thành 9QP.' } }] });
  const view = render(<ListeningReviewWorkspace />);
  await screen.findByRole('button', { name: 'Câu 2 — sai' });
  const card = view.container.querySelector('#listening-review-q-2') as HTMLElement;
  expect(within(card).getByText('Northfield ZX4 8QP')).toBeTruthy();
  expect(within(card).getByText('CHANGE: 8QP')).toBeTruthy();
  expect(within(card).getByText('Westfield ZX4 9QP')).toBeTruthy();
  expect(card.textContent).toContain('✗ Sai');
  expect(card.textContent).toContain('Người nói sửa mã bưu điện thành 9QP.');
});

it('keeps printed values and reference alternatives on a neutral self-check review card', async () => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=synthetic-kc');
  getWith.mockResolvedValue({ attempt_id: 'synthetic-kc', status: 'submitted', title: 'Contact check', score: 0, max_score: 0,
    sections: [{ section_num: 1, title: 'Part 1', transcript: '' }], review: [{ q_num: 2, question_type: 'keep_change',
      self_check: true, correct: null, printed_value: 'Northfield ZX4 8QP', user_answer: 'CHANGE: 9QP',
      expected: 'Westfield ZX4 9QP', alternatives: ['ZX4 9QP', '9QP'],
      solution: { why_correct: 'Người nói sửa mã bưu điện thành 9QP.' } }] });
  const view = render(<ListeningReviewWorkspace />);
  await screen.findByRole('button', { name: 'Câu 2 — Tự đối chiếu' });
  const card = view.container.querySelector('#listening-review-q-2') as HTMLElement;
  expect(within(card).getByText('Northfield ZX4 8QP')).toBeTruthy();
  expect(within(card).getByText('CHANGE: 9QP')).toBeTruthy();
  expect(within(card).getByText('Westfield ZX4 9QP')).toBeTruthy();
  expect(card.textContent).toContain('Đáp án tham khảo:');
  expect(card.textContent).toContain('Westfield ZX4 9QP hoặc ZX4 9QP hoặc 9QP');
  expect(card.textContent).toContain('Người nói sửa mã bưu điện thành 9QP.');
  expect(card.hasAttribute('data-correct')).toBe(false);
});

it('resumed attempts restore KEEP/CHANGE and patch the canonical string contract on edit', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
  const attempt = {
    attempt_id: 'kc-att-1',
    started_at: new Date().toISOString(),
    renderer_affinity: 'next',
    attempt_purpose: 'practice',
    answers: [{ q_num: 2, user_answer: 'CHANGE: Westfield ZX4 9QP' }],
  };
  get.mockImplementation(async (path: string) => (path.includes('/in-progress') ? { attempt } : paper));
  getWith.mockImplementation(async (path: string) => {
    if (path.endsWith('/review-flags')) return { attempt_id: 'kc-att-1', protocol: 'question-cas-v1', review_flags: [] };
    return { attempt };
  });
  post.mockResolvedValue({ renderer_affinity: 'next' });
  patchWith.mockResolvedValue({ attempt_id: 'kc-att-1', ok: true });

  window.history.replaceState(null, '', '/listening/test/session?id=synthetic-kc');
  render(<ListeningTestSession />);

  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  const input = await screen.findByRole('textbox', { name: 'Corrected value — Question 2' }) as HTMLInputElement;
  expect(input.value).toBe('Westfield ZX4 9QP');
  expect(input.disabled).toBe(false);

  fireEvent.click(screen.getByRole('radio', { name: 'KEEP — Question 2' }));
  expect(input.value).toBe('');
  expect(input.disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(patchWith).toHaveBeenCalledWith(
    '/api/listening/tests/attempts/kc-att-1/answers',
    { q_num: 2, user_answer: 'KEEP' },
    expect.any(Object),
    expect.objectContaining({ noRedirect: true }),
  );

  patchWith.mockClear();
  fireEvent.click(screen.getByRole('radio', { name: 'CHANGE — Question 2' }));
  fireEvent.change(input, { target: { value: '9QP' } });
  expect(input.required).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(patchWith).toHaveBeenCalledWith(
    '/api/listening/tests/attempts/kc-att-1/answers',
    { q_num: 2, user_answer: 'CHANGE: 9QP' },
    expect.any(Object),
    expect.objectContaining({ noRedirect: true }),
  );
});
