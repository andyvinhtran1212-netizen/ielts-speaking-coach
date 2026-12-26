// WRITING-MOVE-OWN-PARAGRAPH-1 (FREETRIAL-0047 FR-019, Q-9): a paragraph copied or cut from the answer that is open,
// or from its outline, can be pasted back whatever its length, and is not logged. Text from outside keeps the old rules.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({ useLearnerV2: () => ({ state: 'off', accountId: 'u-1' }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: '' }));

import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';

const A = 'asg-1';
const PROMPT = { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks.' };
const assignment = { id: A, name: 'Bài lớp', status: 'pending', renderer_affinity: 'next', writing_prompts: PROMPT };
const own = (length: number) => 'Parks give people a place to rest. '.repeat(20).slice(0, length - 1) + '.';
const outside = (length: number) => 'Text that was written somewhere else. '.repeat(20).slice(0, length - 1) + '!';
let logged: Array<{ char_count: number; blocked: boolean }>;
let saved: Array<{ paste_events?: Array<{ char_count: number }> }>;

beforeEach(() => {
  logged = []; saved = [];
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  vi.stubGlobal('WritingSubmitReceipt', { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() });
  vi.stubGlobal('WC', { escapeHtml: (value: unknown) => String(value ?? '') });
  const read = async (path: string) => {
    if (path === '/api/student/permissions') return { writing: true };
    if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [assignment] };
    if (path === `/api/writing/my-assignments/${A}`) return { assignment, draft: null, timer: { is_timed: false } };
    if (path === '/api/writing/my-essays') return { essays: [] };
    if (path === '/api/writing/prompt-bank') return { enabled: true, prompts: [PROMPT] };
    if (path === '/api/writing/self-practice/eligibility') return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
    return {};
  };
  const write = async (path: string, body: never) => {
    if (path.endsWith('/paste-log')) { logged.push(body); return {}; }
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/start')) return { started: true, timer: { is_timed: false } };
    if (path === '/api/writing/self-practice/sessions') return { session_id: 'sp-1', prompt_id: 'p-1', draft_text: '', paste_events: [], prompt: PROMPT };
    return {};
  };
  const patch = async (_path: string, body: never) => { saved.push(body); return { assignment_id: A }; };
  vi.stubGlobal('api', { get: read, getWith: read, post: write, postWith: write, patch, patchWith: patch });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const box = () => document.querySelector<HTMLTextAreaElement>('#modal-essay-textarea')!;
const outline = (part = 'body1') => document.querySelector<HTMLTextAreaElement>(`#sp-outline-${part}`)!;
const openSelfPractice = async () => {
  await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-1"]')).toBeTruthy());
  fireEvent.click(document.querySelector('[data-pb-write-id="p-1"]')!);
  await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
};
const openClassEditor = async () => {
  await waitFor(() => expect(document.querySelector('.btn-start-assignment')).toBeTruthy());
  fireEvent.click(document.querySelector('.btn-start-assignment')!);
  await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
};
const close = () => fireEvent.click(document.getElementById('modal-close')!);

const PLACES = {
  'exam room': async () => {
    vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'test', examRoomSurfaces: ['writing'] });
    window.history.replaceState(null, '', `/writing/dashboard?assignment_id=${A}`);
    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-writing-exam-room-root] #modal-essay-textarea')).toBeTruthy());
    await waitFor(() => expect(box().readOnly).toBe(false));
  },
  'class editor': async () => {
    window.history.replaceState(null, '', `/writing/dashboard?assignment_id=${A}`);
    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
  },
  'self practice': async () => {
    window.history.replaceState(null, '', '/writing/dashboard');
    render(<><WritingShell /><WritingBehavior /></>);
    await openSelfPractice();
  },
};

/** What the browser does: the handler runs first, and the text goes in unless it said no. */
function paste(field: HTMLTextAreaElement, text: string): boolean {
  const went = fireEvent.paste(field, { clipboardData: { getData: () => text } });
  if (went) fireEvent.change(field, { target: { value: field.value + text } });
  return went;
}
function take(kind: 'cut' | 'copy', field: HTMLTextAreaElement, text: string) {
  fireEvent.change(field, { target: { value: `Before. ${text}` } });
  field.setSelectionRange(8, 8 + text.length);
  fireEvent[kind](field);
  if (kind === 'cut') fireEvent.change(field, { target: { value: 'Before. ' } });
}
/** Every paste the server hears about, from either place that tells it. */
async function records(place: string) {
  if (place !== 'self practice') { await act(async () => {}); return logged.map((one) => one.char_count); }
  const already = saved.length;
  fireEvent.click(document.getElementById('modal-btn-save')!);
  await waitFor(() => expect(saved.length).toBeGreaterThan(already));
  return saved.at(-1)!.paste_events!.map((one) => one.char_count);
}
const warned = () => document.body.textContent!.includes('Không dán được đoạn dài');

describe.each(Object.keys(PLACES) as Array<keyof typeof PLACES>)('%s', (place) => {
  beforeEach(async () => { await PLACES[place](); });

  it.each(['cut', 'copy'] as const)('%s 230 characters of the essay and paste them back', async (kind) => {
    take(kind, box(), own(230));
    expect(paste(box(), own(230))).toBe(true);
    expect(box().value.endsWith(own(230))).toBe(true);
    expect(warned()).toBe(false);
    expect(await records(place)).toEqual([]);
  });

  it('230 characters from outside stay blocked and logged, also after a cut in the essay', async () => {
    take('cut', box(), own(230));
    expect(paste(box(), outside(230))).toBe(false);
    expect(warned()).toBe(true);
    expect(await records(place)).toEqual([230]);
    if (place !== 'self practice') expect(logged[0].blocked).toBe(true);
  });

  it('one more character makes it other text', async () => {
    take('cut', box(), own(230));
    expect(paste(box(), `${own(230)}x`)).toBe(false);
  });

  it('120 characters: the essay\'s own are not logged, others are', async () => {
    take('cut', box(), own(120));
    expect(paste(box(), own(120))).toBe(true);
    expect(await records(place)).toEqual([]);
    expect(paste(box(), outside(120))).toBe(true);
    expect(await records(place)).toEqual([120]);
  });

  it('copying with nothing selected does not lose the paragraph that was cut', () => {
    take('cut', box(), own(230));
    box().setSelectionRange(0, 0);
    fireEvent.copy(box());
    expect(paste(box(), own(230))).toBe(true);
  });

  it('a clipboard that writes line breaks as \\r\\n still matches', () => {
    const paragraphs = `${own(150)}\n\n${own(150)}`;
    take('cut', box(), paragraphs);
    expect(paste(box(), paragraphs.replaceAll('\n', '\r\n'))).toBe(true);
  });
});

it('a paragraph cut in a class assignment is outside text in self practice, and the other way round', async () => {
  await PLACES['class editor']();
  take('cut', box(), own(230));
  close();
  await openSelfPractice();
  expect(paste(box(), own(230))).toBe(false);
  take('cut', box(), own(240));
  close();
  await openClassEditor();
  expect(paste(box(), own(240))).toBe(false);
});

describe('the Task 2 outline', () => {
  beforeEach(async () => { await PLACES['self practice'](); });

  it('a note of 230 characters cut there goes back into the outline and into the essay', async () => {
    take('cut', outline(), own(230));
    fireEvent.copy(outline('body2')); // nothing selected
    expect(paste(outline('body2'), own(230))).toBe(true);
    expect(paste(box(), own(230))).toBe(true);
    expect(warned()).toBe(false);
    expect(await records('self practice')).toEqual([]);
  });

  it('an outline that once took outside text vouches for nothing', async () => {
    expect(paste(outline(), outside(120))).toBe(true);
    take('cut', outline(), own(230));
    expect(paste(outline(), own(230))).toBe(false);
    expect(paste(box(), own(230))).toBe(false);
    expect(await records('self practice')).toEqual([120, 230, 230]);
  });

  it('230 characters from outside stay blocked', () => {
    expect(paste(outline(), outside(230))).toBe(false);
    expect(warned()).toBe(true);
  });
});
