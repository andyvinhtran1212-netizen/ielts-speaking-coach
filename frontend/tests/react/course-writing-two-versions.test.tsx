// COURSE-WRITING-DRAFT-TWO-DEVICES-1: the course page when one answer was
// written differently on two devices, and when the server draft arrives late.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'student-A' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { CourseBehavior } from '@/app/(authed)/course/exercises/course-behavior';
import { CourseShell } from '@/app/(authed)/course/exercises/page-shell';
import { draftKey, PUSH_DELAY_MS } from '@/public/js/course-writing.js';

const questions = ['E1', 'E2'].map((qid) => ({ qid, type: 'writing', prompt: `Prompt ${qid}`, subtype: 'E1' }));
const draftPath = '/api/quiz/course/writing/draft';
const box = (n: number) => screen.getByRole('textbox', { name: `Câu trả lời cho câu ${n}` }) as HTMLTextAreaElement;

let writing: Record<string, unknown>;
let api: Record<string, ReturnType<typeof vi.fn>>;
beforeEach(() => {
  writing = { questions, submitted: false, item_id: 'item', attempt_no: 1, draft: null, draft_unavailable: false };
  api = {
    get: vi.fn(async (path: string) => {
      if (path.includes('/course-resume')) return { session_id: null, answered: [], completed: [], item_id: null };
      if (path.startsWith('/api/quiz/course/writing')) return writing;
      return { bank: { id: 'bank', title: 'Writing' }, questions };
    }),
    post: vi.fn(async () => ({})), postWith: vi.fn(async () => ({})),
  };
  (window as unknown as { api: unknown }).api = api;
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  window.history.replaceState({}, '', '/course/exercises?bank=bank');
});
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); vi.restoreAllMocks(); });

const drafts = () => [...api.post.mock.calls, ...api.postWith.mock.calls].filter(([path]) => path === draftPath);
async function openPage() {
  render(<><CourseShell /><CourseBehavior /></>);
  await waitFor(() => expect(document.querySelector('.cw-bar')).not.toBeNull());
  await act(async () => {});
}

it('shows both versions, holds the draft and the submit, and returns to the box after a choice', async () => {
  localStorage.setItem(draftKey('bank', 'student-A', 'item'), JSON.stringify({ E1: 'from this device', E2: 'same' }));
  writing.draft = { answers: { E1: 'from the phone', E2: 'same' } };
  await openPage();
  expect(screen.getByRole('link', { name: 'Câu 1' }).getAttribute('href')).toBe('#cw-E1');
  const versions = screen.getByRole('group', { name: 'Hai bản của câu 1' });
  expect(within(versions).getByText('from this device')).toBeTruthy();
  expect(within(versions).getByText('from the phone')).toBeTruthy();
  expect(box(2).value).toBe('same');
  expect((screen.getByRole('button', { name: 'Nộp phần tự luận' }) as HTMLButtonElement).disabled).toBe(true);
  expect(drafts()).toEqual([]);

  const pick = within(versions).getAllByRole('button', { name: 'Dùng bản này' })[1];
  expect(document.getElementById(pick.getAttribute('aria-describedby')!)?.textContent).toBe('Bản từ máy khác');
  fireEvent.click(pick);
  expect(document.activeElement).toBe(box(1));
  expect(box(1).value).toBe('from the phone');
  expect(screen.queryByRole('group', { name: 'Hai bản của câu 1' })).toBeNull();
  expect(screen.queryByText('Chọn bản muốn giữ.', { exact: false })).toBeNull();
  expect((screen.getByRole('button', { name: 'Nộp phần tự luận' }) as HTMLButtonElement).disabled).toBe(false);
});

it('choosing this device sends its version once', async () => {
  localStorage.setItem(draftKey('bank', 'student-A', 'item'), JSON.stringify({ E1: 'from this device' }));
  writing.draft = { answers: { E1: 'from the phone' } };
  await openPage();
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Dùng bản này' })[0]); });
  expect(box(1).value).toBe('from this device');
  expect(drafts().map(([, body]) => body.answers)).toEqual([{ E1: 'from this device' }]);
});

it('a server draft that could not be read at first fills only the boxes nobody is typing in', async () => {
  writing.draft_unavailable = true;
  await openPage();
  vi.useFakeTimers();
  box(2).focus();
  fireEvent.input(box(2), { target: { value: 'typed here' } });
  const typing = box(2);
  Object.assign(writing, { draft_unavailable: false, draft: { answers: { E1: 'from the phone' } } });
  await act(async () => { await vi.advanceTimersByTimeAsync(PUSH_DELAY_MS); });
  expect(box(1).value).toBe('from the phone');
  expect(box(2)).toBe(typing);
  expect(document.activeElement).toBe(typing);
  expect(typing.value).toBe('typed here');
  expect(drafts().map(([, body]) => body.answers)).toEqual([{ E1: 'from the phone', E2: 'typed here' }]);
});
