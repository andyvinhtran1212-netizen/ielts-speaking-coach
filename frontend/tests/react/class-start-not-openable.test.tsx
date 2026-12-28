// Mục 884 (CLASS-GIVE-STANDARD-UNSTARTABLE-1): when the server refuses (404) to start work given to a class, the
// learner is told to tell the teacher. A library start, a lost connection and a 5xx keep "check your connection".
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: 'learner@example.test' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const TELL_TEACHER = 'Bài này hiện không mở được. Hãy báo giáo viên.';
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const listening = { id: 'paper-a', title: 'Sample Listening', test_type: 'mini', audio_url: 'https://fixture.test/audio.wav',
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'exercise-a', exercise_type: 'dictation_gap_fill', payload: {
    questions: [{ q_num: 1, prompt: 'Prompt 1' }],
    template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
  } }] }],
};
const reading = { test: { test_id: 'paper-a', title: 'Sample Reading', time_limit_minutes: 60, total_questions: 1,
  passages: [{ passage_order: 1, title: 'P', body_markdown: 'B' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Who?' }] }, in_progress: null };
let api: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  api = {
    get: vi.fn(async (path: string) => (path.includes('/in-progress') ? { attempt: null } : listening)),
    getWith: vi.fn(async () => reading),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(),
  };
  Object.assign(window, { api, renderMarkdown: (text: string) => `<p>${text}</p>` });
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/');
});

describe.each([
  { skill: 'Listening', url: '/listening/test/session?id=paper-a', Session: ListeningTestSession, start: /^(Start test|Bắt đầu)/, usual: 'Không thể bắt đầu bài Listening. Kiểm tra kết nối và thử lại.', room: 'listening' },
  { skill: 'Reading', url: '/reading/exam/session?test_id=paper-a', Session: ReadingExamSession, start: /^(Start test|Bắt đầu)/, usual: 'Không thể bắt đầu bài thi. Kiểm tra kết nối và thử lại.', room: 'reading' },
])('$skill', ({ url, Session, start, usual, room }) => {
  it.each([
    { label: 'class work, 404', query: '&class_item=item-a', error: () => http(404), expected: TELL_TEACHER, rooms: [] as string[] },
    { label: 'class work, 404, new exam room', query: '&class_item=item-a', error: () => http(404), expected: TELL_TEACHER, rooms: [room] },
    { label: 'library, 404', query: '', error: () => http(404), expected: usual, rooms: [] },
    { label: 'class work, connection lost', query: '&class_item=item-a', error: () => new TypeError('Failed to fetch'), expected: usual, rooms: [] },
    { label: 'class work, 503', query: '&class_item=item-a', error: () => http(503), expected: usual, rooms: [] },
  ])('$label', async ({ query, error, expected, rooms }) => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: rooms };
    api.postWith.mockRejectedValue(error());
    window.history.replaceState(null, '', url + query);
    render(<Session />);
    fireEvent.click(await screen.findByRole('button', { name: start }));
    expect(await screen.findByText(expected)).toBeTruthy();
    expect(api.postWith.mock.calls[0][0]).toContain('/attempts');
  });

  it('class work that did start keeps the usual message when a later read answers 404', async () => {
    api.postWith.mockImplementation(async (path: string) => {
      if (path.includes('/renderer-affinity')) return { renderer_affinity: 'next' };
      api.get.mockRejectedValue(http(404)); api.getWith.mockRejectedValue(http(404));
      return { attempt_id: 'attempt-a', renderer_affinity: 'next' };
    });
    window.history.replaceState(null, '', `${url}&class_item=item-a`);
    render(<Session />);
    fireEvent.click(await screen.findByRole('button', { name: start }));
    expect(await screen.findByText(usual)).toBeTruthy();
    expect(screen.queryByText(TELL_TEACHER)).toBeNull();
  });
});
