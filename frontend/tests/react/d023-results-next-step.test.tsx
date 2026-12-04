import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { ReadingRoomState } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-room';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningPracticeRun } from '@/app/(authed-listening-practice-run)/listening/practice-run/practice-run-player';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-d023', email: 'learner@example.test' } }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('D-023 item 3 & 5: Reading results, Làm gì tiếp, retry, and Vietnamese state screens', () => {
  const readingPaper = {
    test_id: 'reading-1',
    title: 'Reading Test One',
    test_type: 'full',
    time_limit_minutes: 60,
    total_questions: 1,
    passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Passage content' }],
    questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question 1' }],
  };

  function setupReading({ libraryItems, openOnBootAfterSubmit = false, failBootAfterSubmit = false }: { libraryItems: Array<{ test_id: string; title: string }>; openOnBootAfterSubmit?: boolean; failBootAfterSubmit?: boolean }) {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=reading-1&from=full');
    let attempts = 0;
    let submitted = false;
    const api = {
      get: vi.fn(),
      getWith: vi.fn(async (url: string) => {
        if (url.startsWith('/api/reading/test?')) return { items: libraryItems, total: libraryItems.length };
        if (url.endsWith('/review-flags')) return { attempt_id: `att-${Math.max(1, attempts)}`, protocol: 'question-cas-v1', review_flags: [] };
        if (url.includes('/boot')) {
          if (submitted && failBootAfterSubmit) throw new Error('network down');
          if (submitted) {
            return {
              test: readingPaper,
              in_progress: openOnBootAfterSubmit
                ? { attempt_id: 'att-other-tab', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next' }
                : null,
            };
          }
          return {
            test: readingPaper,
            in_progress: {
              attempt_id: attempts ? `att-${attempts}` : 'att-1',
              started_at: new Date().toISOString(),
              time_limit_minutes: 60,
              answers: [],
              renderer_affinity: 'next',
            },
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      }),
      postWith: vi.fn(async (url: string) => {
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url.endsWith('/attempts')) {
          attempts += 1;
          submitted = false;
          return { attempt_id: `att-${attempts}` };
        }
        if (url.endsWith('/submit')) {
          submitted = true;
          return {
            attempt_id: attempts ? `att-${attempts}` : 'att-1',
            score: 1,
            max_score: 1,
            band_estimate: 6.5,
            per_question: [{ q_num: 1, correct: true, user_answer: 'yes' }],
          };
        }
        throw new Error(`Unexpected POST ${url}`);
      }),
      patchWith: vi.fn(async (_url: string, body: { q_num: number }) => ({ attempt_id: attempts ? `att-${attempts}` : 'att-1', q_num: body.q_num })),
    };
    Object.assign(window, { api, MockHook: undefined, renderMarkdown: (s: string) => s });
    return { api, getAttempts: () => attempts };
  }

  it('shows Làm gì tiếp with Xem lại đáp án, Làm lại đề này, Đề tiếp, Về danh sách đề and restarts cleanly on retry', async () => {
    const { api, getAttempts } = setupReading({
      libraryItems: [
        { test_id: 'reading-1', title: 'Reading Test One' },
        { test_id: 'reading-2', title: 'Reading Test Two' },
      ],
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    // Active exam stays English
    expect(screen.getByRole('button', { name: 'Submit', exact: true })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Submit', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answers', exact: true }));

    await screen.findByRole('heading', { level: 1, name: 'Kết quả' });
    expect(screen.getByRole('heading', { level: 2, name: 'Làm gì tiếp' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Xem lại đáp án/ }).getAttribute('href')).toContain('/reading/review?attempt_id=att-1');
    const nextLink = await screen.findByRole('link', { name: /Đề tiếp: Reading Test Two/ });
    expect(nextLink.getAttribute('href')).toBe('/core-player/launch?surface=reading_exam&test_id=reading-2&from=full');
    expect(screen.getByRole('link', { name: 'Về danh sách đề' }).getAttribute('href')).toBe('/reading/test');

    // Clicking "Làm lại đề này" starts a fresh attempt and returns to active test
    fireEvent.click(screen.getByRole('button', { name: 'Làm lại đề này' }));
    await waitFor(() => expect(getAttempts()).toBe(1));
    await screen.findByLabelText('Answer 1');
    expect(api.postWith.mock.calls.some(([url]) => String(url).endsWith('/attempts'))).toBe(true);
  });

  it('hides Đề tiếp when the completed test is the last item in the library', async () => {
    setupReading({ libraryItems: [{ test_id: 'reading-1', title: 'Reading Test One' }] });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answers', exact: true }));
    await screen.findByRole('heading', { level: 1, name: 'Kết quả' });
    await waitFor(() => expect(screen.queryByRole('link', { name: /Đề tiếp:/ })).toBeNull());
  });

  it('renders ReadingRoomState loading and error screens in Vietnamese', () => {
    const { rerender } = render(<ReadingRoomState kind="loading" backHref="/reading/test" />);
    expect(screen.getByText('Đang tải bài thi…')).toBeTruthy();
    const onRetry = vi.fn();
    rerender(<ReadingRoomState kind="error" backHref="/reading/test" onRetry={onRetry} />);
    expect(screen.getByText('Đã xảy ra lỗi')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: 'Về danh sách đề' }).getAttribute('href')).toBe('/reading/test');
  });

  it('resets submitOutcome to idle when retrying inside Reading exam-room and allows submitting retry round (Codex P1)', async () => {
    (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__ = {
      environment: 'staging', examRoomSurfaces: ['reading'],
    };
    const { api, getAttempts } = setupReading({ libraryItems: [{ test_id: 'reading-1', title: 'Reading Test One' }] });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Submit', exact: true }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Submit', exact: true }));
    const dialog1 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog1).getByRole('button', { name: 'Submit', exact: true }));
    await screen.findByRole('heading', { level: 1, name: 'Kết quả' });

    fireEvent.click(screen.getByRole('button', { name: 'Làm lại đề này' }));
    await waitFor(() => expect(getAttempts()).toBe(1));
    const input = await screen.findByLabelText('Answer 1');
    fireEvent.change(input, { target: { value: 'retried' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Submit', exact: true }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Submit', exact: true }));
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Submit', exact: true }));
    await screen.findByRole('heading', { level: 1, name: 'Kết quả' });
    expect(api.postWith.mock.calls.filter(([url]) => String(url).endsWith('/submit'))).toHaveLength(2);
  });

  it('checks server state before restarting Reading and preserves an open attempt or error without overwriting', async () => {
    const { api, getAttempts } = setupReading({
      libraryItems: [{ test_id: 'reading-1', title: 'Reading Test One' }],
      openOnBootAfterSubmit: true,
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answers', exact: true }));
    await screen.findByRole('heading', { level: 1, name: 'Kết quả' });

    fireEvent.click(screen.getByRole('button', { name: 'Làm lại đề này' }));
    expect(await screen.findByRole('button', { name: 'Resume test' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start a new attempt' })).toBeTruthy();
    expect(getAttempts()).toBe(0);
    expect(api.postWith.mock.calls.some(([url]) => String(url).endsWith('/attempts'))).toBe(false);

    cleanup();
    const failed = setupReading({
      libraryItems: [{ test_id: 'reading-1', title: 'Reading Test One' }],
      failBootAfterSubmit: true,
    });
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answers', exact: true }));
    await screen.findByRole('heading', { level: 1, name: 'Kết quả' });
    fireEvent.click(screen.getByRole('button', { name: 'Làm lại đề này' }));
    await screen.findByText(/Không tải được bài thi/);
    expect(failed.getAttempts()).toBe(0);
  });
});

describe('D-023 item 4 & 5: Listening test results, Làm gì tiếp, retry, and dictation preservation', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  const listeningPaper = {
    id: 'lsn-1',
    title: 'Listening Test One',
    test_type: 'full',
    audio_url: 'https://fixture.test/audio.wav',
    sections: [{
      section_num: 1,
      title: 'Part 1',
      exercises: [{
        id: 'ex-1',
        exercise_type: 'dictation_gap_fill',
        payload: {
          questions: [{ q_num: 1, prompt: 'Item ____' }],
          template: { heading: 'Notes', groups: [{ heading: 'List', items: [{ q_num: 1, prefix: 'Item' }] }] },
        },
      }],
    }],
  };

  it('shows Xem lại đáp án, Làm lại đề này, Đề tiếp, Dictation practice, Về danh sách đề and restarts cleanly', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=lsn-1&from=full');
    let attempts = 0;
    let submitted = false;
    const api = {
      get: vi.fn(async (url: string) => {
        if (url.includes('/in-progress')) {
          if (submitted && attempts === 0) return { attempt: null };
          return { attempt: { attempt_id: `l-att-${Math.max(1, attempts)}`, started_at: new Date().toISOString(), answers: [], renderer_affinity: 'next' } };
        }
        return listeningPaper;
      }),
      getWith: vi.fn(async (url: string) => {
        if (url.startsWith('/api/listening/tests?')) {
          return {
            items: [
              { id: 'lsn-1', title: 'Listening Test One' },
              { id: 'lsn-2', title: 'Listening Test Two' },
            ],
          };
        }
        if (url.endsWith('/review-flags')) return { attempt_id: 'l-att-1', protocol: 'question-cas-v1', review_flags: [] };
        throw new Error(`Unexpected getWith ${url}`);
      }),
      post: vi.fn(async () => ({ renderer_affinity: 'next' })),
      postWith: vi.fn(async (url: string) => {
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url.endsWith('/attempts')) {
          attempts += 1;
          submitted = false;
          return { attempt_id: `l-att-${attempts}` };
        }
        if (url.endsWith('/submit')) {
          submitted = true;
          return { attempt_id: 'l-att-1', score: 1, max_score: 1, per_question: [{ q_num: 1, correct: true, user_answer: 'yes' }] };
        }
        throw new Error(`Unexpected postWith ${url}`);
      }),
      patchWith: vi.fn(async () => ({ ok: true })),
    };
    Object.assign(window, { api, MockHook: undefined });

    render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    // Active exam stays English
    fireEvent.click(await screen.findByRole('button', { name: 'Submit answers', exact: true }));
    const dialog = await screen.findByRole('dialog', { name: 'Submit answers?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers', exact: true }));

    await screen.findByRole('heading', { level: 1, name: 'Kết quả' });
    expect(screen.getByRole('heading', { level: 2, name: 'Làm gì tiếp' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Xem lại đáp án/ }).getAttribute('href')).toContain('/listening/review?attempt_id=l-att-1');
    const nextLink = await screen.findByRole('link', { name: /Đề tiếp: Listening Test Two/ });
    expect(nextLink.getAttribute('href')).toBe('/core-player/launch?surface=listening_test&id=lsn-2&from=full');
    expect(screen.getByRole('link', { name: 'Dictation practice' }).getAttribute('href')).toBe('/core-player/launch?surface=listening_dictation&test_id=lsn-1');
    expect(screen.getByRole('link', { name: 'Về danh sách đề' }).getAttribute('href')).toBe('/listening/tests');

    fireEvent.click(screen.getByRole('button', { name: 'Làm lại đề này' }));
    await waitFor(() => expect(attempts).toBe(1));
    await screen.findByLabelText('Answer 1');
  });

  it('preserves open Listening attempt on retry until user confirms replacement', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=lsn-1&from=full');
    let attempts = 0;
    const api = {
      get: vi.fn(async (url: string) => {
        if (url.includes('/in-progress')) {
          return { attempt: { attempt_id: 'l-att-open', started_at: new Date().toISOString(), answers: [], renderer_affinity: 'next' } };
        }
        return listeningPaper;
      }),
      getWith: vi.fn(async (url: string) => {
        if (url.startsWith('/api/listening/tests?')) return { items: [{ id: 'lsn-1', title: 'Listening Test One' }] };
        if (url.endsWith('/review-flags')) return { attempt_id: 'l-att-open', protocol: 'question-cas-v1', review_flags: [] };
        throw new Error(`Unexpected getWith ${url}`);
      }),
      post: vi.fn(async () => ({ renderer_affinity: 'next' })),
      postWith: vi.fn(async (url: string) => {
        if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
        if (url.endsWith('/attempts')) { attempts += 1; return { attempt_id: `l-att-${attempts}` }; }
        if (url.endsWith('/submit')) return { attempt_id: 'l-att-open', score: 1, max_score: 1, per_question: [] };
        throw new Error(`Unexpected postWith ${url}`);
      }),
      patchWith: vi.fn(async () => ({ ok: true })),
    };
    Object.assign(window, { api, MockHook: undefined });

    render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Submit answers', exact: true }));
    const dialog = await screen.findByRole('dialog', { name: 'Submit answers?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers', exact: true }));
    await screen.findByRole('heading', { level: 1, name: 'Kết quả' });

    fireEvent.click(screen.getByRole('button', { name: 'Làm lại đề này' }));
    expect(await screen.findByRole('button', { name: 'Resume test' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start a new attempt' })).toBeTruthy();
    expect(attempts).toBe(0);
  });
});

describe('D-023 item 4: Listening practice-run Làm lại and Bài kế', () => {
  it('shows Làm lại and Bài kế on the summary screen and restarts cleanly on click', async () => {
    window.history.replaceState(null, '', '/listening/practice-run?id=pr-1');
    let attemptStarts = 0;
    const api = {
      getWith: vi.fn(async (url: string) => {
        if (url === '/api/listening/tests/pr-1') {
          return {
            id: 'pr-1',
            title: 'Practice One',
            test_type: 'practice',
            audio_url: 'https://fixture.test/pr1.mp3',
            sections: [{
              section_num: 1,
              exercises: [{
                payload: {
                  questions: [{ q_num: 1, prompt: 'Pick one', options: [{ letter: 'A', text: 'Alpha' }] }],
                },
              }],
            }],
          };
        }
        if (url === '/api/listening/tests/pr-1/practice-windows') {
          return { test_id: 'pr-1', windows: { 1: { start: 0, end: 5 } } };
        }
        if (url === '/api/listening/tests/pr-1/attempts/in-progress') {
          return { attempt: null };
        }
        if (url.startsWith('/api/listening/tests?test_type=practice')) {
          return {
            items: [
              { id: 'pr-1', title: 'Practice One', practice_group: 'section' },
              { id: 'pr-2', title: 'Practice Two', practice_group: 'section' },
            ],
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      }),
      postWith: vi.fn(async (url: string) => {
        if (url === '/api/listening/tests/pr-1/attempts') {
          attemptStarts += 1;
          return { attempt_id: `pr-att-${attemptStarts}`, status: 'in_progress' };
        }
        if (url.endsWith('/check')) {
          return { q_num: 1, correct: true, canonical_correct: true, recorded: true, answered_before: false };
        }
        if (url.endsWith('/submit')) {
          return {
            attempt_id: `pr-att-${attemptStarts}`,
            score: 1,
            max_score: 1,
            per_question: [{ q_num: 1, correct: true, user_answer: 'A', expected: 'A' }],
          };
        }
        throw new Error(`Unexpected POST ${url}`);
      }),
    };
    Object.assign(window, { api });

    render(<ListeningPracticeRun />);
    const option = await screen.findByLabelText(/Alpha/);
    fireEvent.click(option);
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    await screen.findByText('Chính xác.');
    fireEvent.click(screen.getByRole('button', { name: /Xem tổng kết/ }));

    await screen.findByRole('heading', { level: 2, name: 'Làm gì tiếp' });
    const nextLink = await screen.findByRole('link', { name: /Bài kế: Practice Two/ });
    expect(nextLink.getAttribute('href')).toBe('/listening/practice-run?id=pr-2');
    expect(screen.getByRole('link', { name: 'Về thư viện Luyện nhanh' }).getAttribute('href')).toBe('/listening/practice');

    fireEvent.click(screen.getByRole('button', { name: 'Làm lại' }));
    await waitFor(() => expect(attemptStarts).toBe(2));
    await screen.findByRole('button', { name: 'Kiểm tra' });
  });
});
