// Item 939: a Part 2 cue card pasted into "Dùng đề của bạn" while the form is on another Part.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
const ME = '550e8400-e29b-41d4-a716-446655440001';
const drafts = vi.hoisted(() => ({ saved: null as any, save: vi.fn() }));
vi.mock('@/lib/learner-tab-drafts.mjs', () => ({
  createLearnerTabDrafts: () => ({
    read: () => ({ value: drafts.saved, restored: Boolean(drafts.saved), status: 'ready', reason: '' }),
    save: (value: any) => { drafts.save(value); return { value, restored: false, status: 'ready', reason: '' }; },
    discard: vi.fn(), dispose: vi.fn(),
  }),
}));

import { OwnTopicDialog, validOwnTopic } from '@/components/learner/speaking-setup/own-topic-dialog';

const CARD = 'Describe a trip you enjoyed.\nYou should say:\n- where you went\n- who you went with\n- why you enjoyed it';
const NO_BULLETS = CARD.replaceAll('- ', '');
const ONE_LINE = 'Describe a trip you enjoyed. You should say where you went and why.';
const MOVED = 'Đây là thẻ đề Part 2, nên buổi luyện chuyển sang Part 2.';
const looksLike = (part: number) => `Đoạn này giống thẻ đề Part 2. Ở Part ${part}, mỗi dòng sẽ thành một câu hỏi riêng.`;
const FIRST_TEN = 'Chỉ 10 câu đầu được dùng.';

const w = window as any;
const post = vi.fn();
let parser: unknown;

beforeAll(async () => {
  await import('../../public/js/cue-card-detector.js' as string);
  parser = w.CueCardDetector;
});
beforeEach(() => {
  w.CueCardDetector = parser;
  drafts.saved = null;
  sessionStorage.clear();
  HTMLDialogElement.prototype.showModal = function show() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
  post.mockImplementation(async (_p: string, body: any) => ({ id: body.client_session_id, session_id: body.client_session_id, questions: body.questions }));
  w.api = { postWith: post, post };
  w.getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: ME }, access_token: 'tok' } }, error: null }) },
  });
  vi.stubGlobal('location', { ...window.location, assign: vi.fn() });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const box = () => screen.getByLabelText('Câu hỏi của bạn') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const pick = (part: number) => fireEvent.click(screen.getByRole('radio', { name: `Part ${part}`, hidden: true }));
const chosen = () => (screen.getAllByRole('radio', { hidden: true }) as HTMLInputElement[]).find((r) => r.checked)?.value;
const notes = () => [MOVED, looksLike(1), looksLike(3), FIRST_TEN].filter((text) => screen.queryByText(text));
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name, hidden: true }));
const begin = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu luyện', hidden: true })); });
const sentTo = (end: string) => post.mock.calls.filter(([path]) => String(path).endsWith(end)).map(([, body]) => body);

function open(part = 1, onQuestions = true) {
  render(<OwnTopicDialog accountId={ME} open part={part} mode="practice" modeLabel="Từng câu" onClose={() => {}} />);
  if (onQuestions) tab('Dán câu hỏi');
}

describe('a card pasted on another Part', () => {
  it.each([1, 3])('from Part %i: moves to Part 2, says so, and starts one card', async (part) => {
    open(part);
    type(CARD);
    expect([chosen(), notes()]).toEqual(['2', [MOVED]]);
    const saved = drafts.save.mock.lastCall![0];
    expect(saved).toMatchObject({ part: 2, questions: CARD });
    expect(validOwnTopic(saved)).toBe(true);
    await begin();
    expect(sentTo('/sessions')).toEqual([expect.objectContaining({ part: 2 })]);
    expect(sentTo('/questions/custom')[0].questions).toEqual([expect.objectContaining({ type: 'cue_card', prompt: CARD })]);
  });

  it('a Part chosen after that stands while the card is edited, with a reminder; an empty box starts over', () => {
    open(3);
    type(CARD);
    pick(1);
    expect([chosen(), notes()]).toEqual(['1', [looksLike(1)]]);
    type(`${CARD} so much`);
    type(CARD.split('\n').slice(0, 3).join('\n'));
    type(CARD);
    expect([chosen(), notes()]).toEqual(['1', [looksLike(1)]]);
    type('');
    expect([chosen(), notes()]).toEqual(['1', []]);
    type(CARD);
    expect([chosen(), notes()]).toEqual(['2', [MOVED]]);
  });

  it('emptying the box after the move goes back to the Part before it', () => {
    open(3);
    type(CARD);
    type('');
    expect([chosen(), notes()]).toEqual(['3', []]);
    expect(drafts.save).toHaveBeenLastCalledWith(expect.objectContaining({ part: 3, questions: '' }));
  });

  it('the note leaves once the text is no longer a card', () => {
    open(1);
    type(CARD);
    type('Describe a trip you enjoyed.');
    expect([chosen(), notes()]).toEqual(['2', []]);
  });

  it('"Nhập chủ đề" shows none of the notes', () => {
    open(1);
    type(CARD);
    pick(1);
    tab('Nhập chủ đề');
    expect(notes()).toEqual([]);
  });
});

describe('text that only looks like a card, or is long', () => {
  it.each([
    ['bullets lost', NO_BULLETS], ['all on one line', ONE_LINE],
    ['the prompt line behind a dash', 'A trip\n– You should mention: where, when'],
  ])('%s: the Part stays, with a reminder', (_what, text) => {
    open(1);
    type(text);
    expect([chosen(), notes()]).toEqual(['1', [looksLike(1)]]);
  });

  it.each([
    ['a Part 3 question', 'What do you think you should say when a friend is upset?'],
    ['two plain questions', 'Do you cook?\nWho taught you?'],
    ['ten questions and blank lines', Array(10).fill('Do you cook?').join('\n\n')],
  ])('%s: no note', (_what, text) => {
    open(3);
    type(text);
    expect([chosen(), notes()]).toEqual(['3', []]);
  });

  it('thirteen lines: says only ten are used', () => {
    open(1);
    type(Array(13).fill('Do you cook?').join('\n'));
    expect(notes()).toEqual([FIRST_TEN]);
  });
});

describe('a restored draft, and a parser that loads late', () => {
  const load = async () => {
    w.CueCardDetector = parser;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  };

  it.each([true, false])('an old draft with a card on Part 1 keeps Part 1 (parser there: %s)', async (there) => {
    if (!there) delete w.CueCardDetector;
    drafts.saved = { kind: 'questions', part: 1, topic: '', questions: CARD };
    open(1, false);
    await load();
    expect(box().value).toBe(CARD);
    expect([chosen(), notes()]).toEqual(['1', [looksLike(1)]]);
  });

  it('a card pasted before the parser moves the Part once it is there', async () => {
    delete w.CueCardDetector;
    open(1);
    type(CARD);
    expect(chosen()).toBe('1');
    await load();
    expect([chosen(), notes()]).toEqual(['2', [MOVED]]);
  });

  it('a Part picked after that paste is not overridden when the parser arrives', async () => {
    delete w.CueCardDetector;
    open(1);
    type(CARD);
    pick(3);
    await load();
    expect([chosen(), notes()]).toEqual(['3', [looksLike(3)]]);
  });

  it('"Bắt đầu luyện" pressed before the parser still starts one Part 2 card', async () => {
    delete w.CueCardDetector;
    open(1);
    type(CARD);
    await begin();
    await load();
    await waitFor(() => expect(sentTo('/questions/custom')).toHaveLength(1));
    expect(sentTo('/sessions')).toEqual([expect.objectContaining({ part: 2 })]);
    expect(sentTo('/questions/custom')[0].questions).toEqual([expect.objectContaining({ type: 'cue_card' })]);
  });

  it('pressed before the parser, then the questions fail to save: pressing again resends the same run', async () => {
    delete w.CueCardDetector;
    const works = post.getMockImplementation()!;
    let failed = false;
    post.mockImplementation(async (path: string, body: any) => {
      if (path.endsWith('/questions/custom') && !failed) { failed = true; throw new Error('mất mạng'); }
      return works(path, body);
    });
    open(1);
    type(CARD);
    await begin();
    await load();
    await waitFor(() => expect(failed).toBe(true));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Bắt đầu luyện', hidden: true }) as HTMLButtonElement).disabled).toBe(false));
    expect(chosen()).toBe('2');
    await begin();
    await waitFor(() => expect(sentTo('/questions/custom')).toHaveLength(2));
    const runs = sentTo('/sessions');
    expect(runs.map((run) => run.part)).toEqual([2, 2]);
    expect(runs[1].client_session_id).toBe(runs[0].client_session_id);
  });
});
