// Item 626, second part: sending an Advanced Vocabulary step after the sign-in ran
// out. The real api.js and the real sign-in box run here; only the server is fake.
// A refused request must never read as "sent" and drop the answers on this device.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/course/vocabulary',
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import { AdvancedVocabularyLesson } from '@/app/(authed-advanced-vocab)/course/vocabulary/advanced-vocabulary-lesson';
import { AdvancedLessonV2 } from '@/components/learner/vocabulary/advanced-lesson-v2';
import { SessionExpiredGate } from '@/components/session-expired-gate';
import { readDraft } from '@/lib/advanced-vocab-local-draft.mjs';
import { resetDraftSavers } from '@/lib/auth/draft-savers.mjs';

const STEPS = ['vocabulary', 'practice_1', 'practice_2', 'reading', 'controlled_rewrite', 'listening'];
const REWRITES = Array.from({ length: 20 }, (_, i) => `r${i + 1}`);
const EXPIRED = 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.';
const FIRST_TRY = [{ id: '1', submitted_answer: 'x', is_correct: false }, { id: '2', submitted_answer: 'y', is_correct: false }];
const stored = (part: string) => readDraft(window.localStorage, { accountId: 'learner-1', bankId: 'bank-1', itemId: 'item-1' }, part);
const words = (count: number) => Array.from({ length: count }, (_, i) => ({ question_number: i + 1, question_type: 'Summary Completion', stem: `Gap ${i + 1} ____.`, options: [] }));

let server: { signedOut: boolean; done: string[]; listening: object; sent: { path: string; status: number; answers: Record<string, string> }[] };
const lesson = () => ({
  bank: { id: 'bank-1' },
  assignment: { item_id: 'item-1', accepting: true },
  progress: { completed_stages: server.done, sections: [], answers: [] },
  lesson: {
    lesson_id: 'ADV-T01', title: 'Family',
    vocabulary: [{ lexeme_id: 'l1', headword: 'strict', pronunciation: '/s/', part_of_speech: 'adj', level: 'C1', definition_vi: 'n', definition_en: 'm', example: 'e', collocations: [] }],
    practice: { practice_1: [], practice_2: [] },
    activities: {
      reading: { title: 'Text', passages: [{ paragraph: 'A', text: 'P' }], question_material: [], questions: words(3) },
      controlled_rewrite: { content: { prompts: REWRITES.map((id, i) => ({ item_id: id, prompt: `${i + 1}. Prompt ${id}.` })) } },
      listening: { title: 'Tutorial', audio_url: '/a.mp3', sections: [], questions: words(2), ...server.listening },
      writing: { content: { tasks: { task_1: {}, task_2: {} }, idea_map: [] } },
      speaking: { content: { blocks: [] } },
    },
  },
});
const accepted = (path: string) => {
  if (path.endsWith('/controlled-rewrite/complete')) return { solutions: [], submission: { status: 'completed', answers: {} } };
  return { assignment: { completed: true }, answers: [], answer_results: [], progress: { completed_stages: STEPS, sections: [], answers: [] } };
};

let announced = 0;
const countAnnounced = () => { announced += 1; };
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Element.prototype.scrollIntoView = vi.fn();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/course/vocabulary?bank=bank-1&item=item-1');
  announced = 0;
  window.addEventListener('aver:session-expired', countAnnounced);
  server = { signedOut: false, done: [], listening: {}, sent: [] };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(String(url), 'http://localhost').pathname;
    const status = server.signedOut ? 401 : 200;
    if (init.method === 'POST') server.sent.push({ path, status, answers: JSON.parse(String(init.body)).answers });
    const reply = server.signedOut ? { detail: 'Invalid or expired token' }
      : init.method === 'POST' ? accepted(path)
        : path.startsWith('/api/advanced-vocab/lessons/') ? lesson() : {};
    return new Response(JSON.stringify(reply), { status, headers: { 'Content-Type': 'application/json' } });
  }));
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging' };
  (window as any).supabase = { createClient: () => ({ auth: {
    getSession: async () => ({ data: { session: { access_token: 'token', user: { id: 'learner-1' } } } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  } }) };
  window.eval(readFileSync(resolve(process.cwd(), 'public/js/api.js'), 'utf8'));
  (window as any).initSupabase('https://fake.example.test', 'anon');
});
afterEach(() => {
  cleanup();
  window.removeEventListener('aver:session-expired', countAnnounced);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  resetDraftSavers();
});

const boxes = () => screen.getAllByRole('textbox', { hidden: true }) as HTMLInputElement[];
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe.each([
  ['old look', AdvancedVocabularyLesson, { controlled_rewrite: /^Gửi chấm một lần/, reading: 'Hoàn tất Reading', listening: 'Hoàn tất Listening', listening_retry: 'Hoàn tất sửa và xem đáp án' }],
  ['v2 look', AdvancedLessonV2, { controlled_rewrite: /^Nộp một lần/, reading: /^Nộp bước Reading/, listening: /^Nộp bước Listening/, listening_retry: 'Nộp câu đã sửa và xem đáp án' }],
] as const)('%s, signed out', (_name, Page, label) => {
  const press = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole('button', { name, hidden: true })); });

  it.each([
    ['reading', 3, 3, '/reading'],
    ['controlled_rewrite', 4, 20, '/controlled-rewrite/complete'],
    ['listening', 5, 2, '/listening'],
    ['listening_retry', 5, 2, '/listening/guided-retry'],
  ] as const)('%s: the answers stay, one box asks to sign in, and the next send works', async (part, stepsDone, count, path) => {
    server.done = STEPS.slice(0, stepsDone);
    if (part === 'listening_retry') server.listening = { initial_attempt: { answer_results: FIRST_TRY } };
    const open = async () => {
      render(<><SessionExpiredGate /><Page /></>);
      await waitFor(() => expect(boxes()).toHaveLength(count));
    };
    await open();
    boxes().forEach((box, i) => fireEvent.change(box, { target: { value: `answer ${i + 1}` } }));
    const typed = boxes().map((box) => box.value);

    server.signedOut = true;
    await press(label[part]);
    await wait(1000);
    expect(server.sent).toMatchObject([{ path: `/api/advanced-vocab${path}`, status: 401 }]);
    expect(Object.values(stored(part)?.answers || {})).toEqual(typed);
    expect(boxes().map((box) => box.value)).toEqual(typed);
    expect(announced).toBe(1);
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    expect(screen.getByText(EXPIRED, { exact: false })).toBeTruthy();

    // The box leads to /login, which returns here: the page loads again.
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    cleanup();
    server.signedOut = false;
    await open();
    expect(boxes().map((box) => box.value)).toEqual(typed);
    await press(label[part]);
    expect(server.sent).toHaveLength(2);
    expect(server.sent[1]).toMatchObject({ status: 200 });
    expect(Object.values(server.sent[1].answers)).toEqual(typed);
    expect(stored(part)).toBeNull();
  });
});
