// Item 1175: while the browser translates the page the words of a button sit in a child element,
// and that child is what the learner clicks. Buttons still do their work, once; a locked button does nothing.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a', email: null } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// jsdom has no IndexedDB: both invented sentences are already recorded.
vi.mock('/js/course-pronunciation.js', async () => {
  const real = await vi.importActual<any>('@/public/js/course-pronunciation.js');
  const draftStore = { get: async (key: string) => (/:S\d$/.test(key) ? new Blob(['x'], { type: 'audio/webm' }) : null), put: async () => {}, delete: async () => {} };
  return { ...real, createPronunciation: (options: any) => real.createPronunciation({ ...options, draftStore }) };
});

import { CourseBehavior } from '@/app/(authed)/course/exercises/course-behavior';
import { CourseShell } from '@/app/(authed)/course/exercises/page-shell';
import { draftKey } from '@/public/js/course-writing.js';

const mcq = (i: number) => ({ qid: `Q${i}`, type: 'mcq', subtype: 'A1', skill: 'X', item_key: `k${i}`,
  prompt: `Question ${i}?`, options: ['one', 'two', 'three', 'four'], answer: 0, explain: 'Because.', points: 1 });
const essay = { qid: 'E1', type: 'writing', prompt: 'Write one sentence.', subtype: 'E1' };

let questions: any[];
let remoteDraft: { answers: Record<string, string> } | null;
let post: ReturnType<typeof vi.fn>;
let upload: ReturnType<typeof vi.fn>;

beforeAll(() => {
  window.scrollTo = vi.fn() as any;
  URL.createObjectURL = vi.fn(() => 'blob:invented'); URL.revokeObjectURL = vi.fn();
});
beforeEach(() => {
  questions = [mcq(1), mcq(2), mcq(3)]; remoteDraft = null;
  window.history.replaceState(null, '', '/course/exercises?bank=bank-1&class_item=item-1');
  post = vi.fn(async (path: string, body: any) => {
    if (path === '/api/quiz/sessions') return { session_id: 'sess-1' };
    if (path.endsWith('/progress')) return { ok: true, attempts: body.attempts.length };
    if (path === '/api/quiz/course/verdict') return { passed: true, phase: 'full', pct: 100, sections: [{ key: 'pronunciation', completed: false }] };
    if (path === '/api/quiz/course/writing') return new Promise(() => {});
    return {};
  });
  upload = vi.fn(() => new Promise(() => {}));
  (window as any).api = {
    get: vi.fn(async (path: string) => {
      if (path.includes('/course-resume')) return { session_id: null, answered: [], completed: [], item_id: null };
      if (path.startsWith('/api/quiz/course/writing')) return { questions: questions.filter((q) => q.type === 'writing'), submitted: false, item_id: 'item-1', draft: remoteDraft };
      if (path.startsWith('/api/quiz/course/pronunciation')) {
        return { exercise: { title: 'Invented', playback_rates: [0.85, 1], sentences: ['S1', 'S2'].map((id, i) => ({ id, order: i + 1, text: `Sentence ${i + 1}.` })) }, latest_attempt: null };
      }
      return { bank: { id: 'bank-1', title: 'Buổi 1' }, questions, mastery: null };
    }),
    getWith: vi.fn(() => new Promise(() => {})),
    post, postWith: post, upload,
    patch: vi.fn(async () => ({})),
  };
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const start = () => render(<><CourseShell /><CourseBehavior /></>);
const find = async (selector: string) => {
  await waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
  return document.querySelector(selector) as HTMLButtonElement;
};
/** The words of a button, wrapped the way a page translator wraps them. */
function translated(button: Element) {
  const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) if (walker.currentNode.textContent!.trim()) nodes.push(walker.currentNode as Text);
  const wraps = nodes.map((node) => { const font = document.createElement('font'); node.replaceWith(font); font.append(node); return font; });
  return wraps.at(-1)!;
}
const press = async (target: Element) => { await act(async () => { fireEvent.click(target); await new Promise((done) => setTimeout(done, 20)); }); };
const sentTo = (path: string) => post.mock.calls.filter((call) => call[0] === path);

describe('a click on the translated words of a button', () => {
  it('goes to the next question, one at a time', async () => {
    start();
    for (const i of [1, 2]) {
      await waitFor(() => expect(document.body.textContent).toContain(`Question ${i}?`));
      await press(await find('.cx-opt'));
      await press(translated(await find('#cx-go')));
      expect(document.body.textContent).toContain(`Question ${i + 1}?`);
    }
  });

  it('writing: the first click only asks to confirm, the second one hands in, once', async () => {
    questions = [essay];
    start();
    fireEvent.input(await find('.cw-write'), { target: { value: 'I have lived here since 2020.' } });
    await press(translated(await find('#cw-submit')));
    expect(document.querySelector('#cw-confirm')).not.toBeNull();
    expect(sentTo('/api/quiz/course/writing')).toHaveLength(0);
    await press(translated(await find('#cw-confirm')));
    expect(sentTo('/api/quiz/course/writing')).toHaveLength(1);
  });

  it('writing: keeps the version the learner chose', async () => {
    questions = [essay];
    localStorage.setItem(draftKey('bank-1', 'learner-a', 'item-1'), JSON.stringify({ E1: 'text on this laptop' }));
    remoteDraft = { answers: { E1: 'text from the phone' } };
    start();
    await press(translated(await find('.cw-keep[data-side="server"]')));
    expect(document.querySelector('.cw-keep')).toBeNull();
    expect((document.querySelector('.cw-write') as HTMLTextAreaElement).value).toBe('text from the phone');
  });

  it('pronunciation: hands in once, and the locked button sends nothing more', async () => {
    questions = [mcq(1)];
    start();
    await press(await find('.cx-opt'));
    await press(await find('#cx-go'));
    await press(await find('#cx-pronunciation-open'));
    await press(translated(await find('#cp-submit')));
    expect(upload).toHaveBeenCalledTimes(1);
    const locked = await find('#cp-submit');
    expect(locked.disabled).toBe(true);
    await press(translated(locked));
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('a locked button does nothing', async () => {
    start();
    await press(await find('.cx-opt'));
    const go = await find('#cx-go');
    go.disabled = true;
    await press(translated(go));
    expect(document.body.textContent).toContain('Question 1?');
    go.disabled = false;
    await press(go.querySelector('font')!);
    expect(document.body.textContent).toContain('Question 2?');
  });

  it('a click outside any element is ignored', async () => {
    start();
    await find('.cx-opt');
    const errors = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', errors);
    await act(async () => { document.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    window.removeEventListener('error', errors);
    expect(errors).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Question 1?');
  });
});
