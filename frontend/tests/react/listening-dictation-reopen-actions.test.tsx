// DICT-REOPEN-ACTIONS-1 / D-1016: a dictation report opened again offers
// "Luyện lại câu còn sai" and the section list, in both trees. Fake content.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningDictationSession } from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';
import { DictationSessionV2 } from '@/components/learner/listening-session/dictation-session-v2';

const SESSION = '00000000-0000-4000-8000-000000000777';
const OTHER_SESSION = '00000000-0000-4000-8000-000000000778';
const ITEM = '00000000-0000-4000-8000-000000000aaa';
const REPORT_PATH = `/api/listening/tests/dictation/session/${SESSION}`;
const CONTEXT_PATH = `${REPORT_PATH}/practice-context`;
const PICKER = '/listening/dictation/session?test_id=test-1';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: '00000000-0000-0000-0000-000000000456', email: 'a@example.test' } }));
const route = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => route.params,
  usePathname: () => '/listening/dictation/session',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const POLICY = { grading_version: 'legacy-whitespace-v1', reference_sha256: null };
const UNITS = [
  { text: 'Good morning.', start: 1, end: 3, hints: [] },
  { text: 'I like tea.', start: 4, end: 7, hints: ['London'] },
  { text: 'It is late.', start: 8, end: 9, hints: [] },
];
const gradeOf = (text: string, right: boolean) => {
  const words = text.split(' ');
  return {
    ...POLICY, score: right ? 1 : 0.5, is_correct: right, correct_words: right ? words.length : words.length - 1, total_words: words.length,
    diff: words.map((word, index) => (right || index ? { op: 'match', expected: word, actual: word } : { op: 'wrong', expected: word, actual: 'x' })),
  };
};
function reportWith(rights: boolean[], id = SESSION) {
  const results = rights.map((right, index) => ({
    sentence_idx: index, reference: UNITS[index].text, user_text: right ? UNITS[index].text : 'x', ...gradeOf(UNITS[index].text, right),
    listen_count: 1, time_seconds: 3,
  }));
  return {
    id, attempt_id: 'attempt-1', test_id: 'test-1', test_title: 'Fake test', section_num: 1, section_title: 'Fake section', ...POLICY,
    total_sentences: results.length, correct_count: rights.filter(Boolean).length, accuracy: 0.6, total_words: 9, correct_words: 7,
    total_time_seconds: 9, results, error_trends: { op_counts: { miss: 0, wrong: 1, extra: 0 } },
  };
}
const contextFor = (change: Record<string, unknown> = {}, attempt: Record<string, unknown> = {}) => ({
  session_id: SESSION, audio_url: 'https://audio.test/reopened.mp3', audio_duration_seconds: 20, section_count: 4,
  attempt: { attempt_id: 'attempt-1', test_id: 'test-1', section_num: 1, units: UNITS, ...POLICY, ...attempt },
  ...change,
});

let gets: string[];
let writes: Array<{ path: string; body: any }>;
let report: any;
let context: () => any;

beforeEach(() => {
  localStorage.clear();
  gets = []; writes = [];
  auth.user = { id: '00000000-0000-0000-0000-000000000456', email: 'a@example.test' };
  route.params = new URLSearchParams(`session_id=${SESSION}`);
  report = reportWith([true, false, false]);
  context = () => contextFor();
  const read = vi.fn(async (path: string) => {
    if (path.startsWith('/api/listening/')) gets.push(path);
    if (path.endsWith('/practice-context')) return context();
    if (path.includes('/dictation/session/')) return report;
    throw new Error(`Unexpected GET ${path}`);
  });
  const write = vi.fn(async (path: string, body: any) => {
    writes.push({ path, body });
    const index = Number(/sentences\/(\d+)\/practice$/.exec(path)?.[1]);
    if (!Number.isInteger(index)) throw new Error(`Unexpected POST ${path}`);
    return gradeOf(UNITS[index].text, true);
  });
  Object.assign(window, { api: { base: 'https://api.test', get: read, getWith: read, post: write, postWith: write, patch: write, put: write } });
});
afterEach(() => { cleanup(); delete (window as { api?: unknown }).api; });

const trees: Array<{ tree: string; page: ReactElement; saved: string; box: string; check: string; sections: string }> = [
  { tree: 'old', page: <ListeningDictationSession />, saved: '✓ Đã lưu & xác nhận', box: 'Câu trả lời câu 2', check: 'Kiểm tra câu', sections: 'Chọn section khác' },
  { tree: 'new', page: <DictationSessionV2 />, saved: 'Đã lưu. Mở lại vẫn thấy đúng kết quả này.', box: 'Gõ lại câu 2', check: 'Kiểm tra câu này', sections: 'Chọn phần khác' },
];
const retryButton = () => screen.queryByRole('button', { name: /Luyện lại \d+ câu còn sai/ });
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });

describe.each(trees)('reopened dictation report, $tree page', ({ page, saved, box, check, sections }) => {
  it('practises the wrong sentences with this report\'s own audio clip, and writes nothing before a check', async () => {
    const { container } = render(page);
    fireEvent.click(await screen.findByRole('button', { name: 'Luyện lại 2 câu còn sai' }));
    const input = await screen.findByLabelText(box);
    const player = container.querySelector('audio-player')!;
    expect(player.getAttribute('src')).toBe('https://audio.test/reopened.mp3');
    expect([player.getAttribute('segment-start'), player.getAttribute('segment-end')]).toEqual(['4', '7']);
    // An expired address is read again from the same narrow route.
    expect(player.getAttribute('refetch-url')).toBe(CONTEXT_PATH);
    expect(screen.getByText('London')).toBeTruthy();
    fireEvent.change(input, { target: { value: 'I like tea.' } });
    await settle();
    expect(writes).toEqual([]);
    expect(gets).toEqual([REPORT_PATH, CONTEXT_PATH]);

    fireEvent.click(screen.getByRole('button', { name: check }));
    await waitFor(() => expect(writes).toEqual([
      { path: '/api/listening/tests/dictation/attempts/attempt-1/sentences/1/practice', body: { user_transcript: 'I like tea.' } },
    ]));
  });

  it('writes nothing when a homework report is reopened, and keeps the homework links', async () => {
    route.params = new URLSearchParams(`test_id=test-1&class_item=${ITEM}&session_id=${SESSION}`);
    context = () => contextFor({ section_count: null });
    render(page);
    fireEvent.click(await screen.findByRole('button', { name: 'Luyện lại 2 câu còn sai' }));
    await screen.findByLabelText(box);
    await settle();
    expect(writes).toEqual([]);
    expect(gets).toEqual([REPORT_PATH, CONTEXT_PATH]);
    expect(screen.queryByRole('link', { name: sections })).toBeNull();
  });

  it('keeps the list dictation was opened from in the link to the section list', async () => {
    route.params = new URLSearchParams(`test_id=test-1&from=mini&session_id=${SESSION}`);
    render(page);
    expect((await screen.findByRole('link', { name: sections })).getAttribute('href')).toBe(`${PICKER}&from=mini`);
  });

  it('links to the section list only when there is more than one section', async () => {
    const view = render(page);
    expect((await screen.findByRole('link', { name: sections })).getAttribute('href')).toBe(PICKER);
    view.unmount();
    context = () => contextFor({ section_count: 1 });
    render(page);
    await screen.findByRole('button', { name: 'Luyện lại 2 câu còn sai' });
    expect(screen.queryByRole('link', { name: sections })).toBeNull();
  });

  it('has no practice button when every sentence was right', async () => {
    report = reportWith([true, true, true]);
    render(page);
    await screen.findByRole('link', { name: sections });
    expect(retryButton()).toBeNull();
  });

  it.each([403, 404, 409, 422, 500, 0])('keeps the whole report and says nothing when the route answers %s', async (status) => {
    context = () => { throw Object.assign(new Error('refused'), { status }); };
    render(page);
    await screen.findByText(saved);
    await waitFor(() => expect(gets).toContain(CONTEXT_PATH));
    await settle();
    expect(screen.getByText(saved)).toBeTruthy();
    expect(retryButton()).toBeNull();
    expect(screen.queryByRole('link', { name: sections })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['no attempt', contextFor({ attempt: null, audio_url: null })],
    ['no recording', contextFor({ audio_url: null })],
    ['another attempt', contextFor({}, { attempt_id: 'attempt-2' })],
    ['another test', contextFor({}, { test_id: 'test-2' })],
    ['another section', contextFor({}, { section_num: 2 })],
    ['another number of sentences', contextFor({}, { units: UNITS.slice(0, 2) })],
    ['another grading version', contextFor({}, { grading_version: 'lexical-v2', reference_sha256: 'a'.repeat(64) })],
    ['another report', contextFor({ session_id: OTHER_SESSION })],
  ])('has no practice button for %s', async (_name, answer) => {
    context = () => answer;
    render(page);
    await screen.findByText(saved);
    await waitFor(() => expect(gets).toContain(CONTEXT_PATH));
    await settle();
    expect(retryButton()).toBeNull();
  });

  it.each(['session', 'account'])('drops a late answer after the %s changes', async (change) => {
    let release!: (value: unknown) => void;
    context = () => new Promise((resolve) => { release = resolve; });
    const view = render(page);
    await waitFor(() => expect(release).toBeTypeOf('function'));
    const late = release;
    context = () => { throw Object.assign(new Error('refused'), { status: 404 }); };
    if (change === 'session') {
      route.params = new URLSearchParams(`session_id=${OTHER_SESSION}`);
      report = reportWith([true, false, false], OTHER_SESSION);
    } else auth.user = { id: '00000000-0000-0000-0000-000000000999', email: 'b@example.test' };
    view.rerender(page.type === ListeningDictationSession ? <ListeningDictationSession /> : <DictationSessionV2 />);
    await waitFor(() => expect(gets.filter((path) => path.endsWith('/practice-context'))).toHaveLength(2));
    await act(async () => { late(contextFor()); });
    await settle();
    await screen.findByText(saved);
    expect(retryButton()).toBeNull();
  });
});
