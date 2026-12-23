import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const nav = vi.hoisted(() => ({ params: new URLSearchParams({ essay_id: 'essay-open-1', from: 'queue' }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'teacher@averlearning.test' }),
}));

const DRAFT_WARNING = 'Mục đang sửa (ô chữ, thẻ, khung hoặc JSON) còn thay đổi chưa đưa vào draft. Bấm "Lưu vào draft" hoặc "Hủy" ở mục đó trước.';
const NOTE_WARNING = 'Note giảng viên chưa lưu. Bấm "Lưu note" hoặc "Hủy" trước.';
const TYPED = 'Chữ mới gõ.';

let get: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

const FEEDBACK = {
  overallBandScore: 6.5,
  overallBandScoreSummary: 'Good structure.',
  keyTakeaways: { strengths: ['Clear thesis'], areasForImprovement: ['Articles'] },
  criteriaFeedback: {
    mainCriterion: { title: 'Task Response', explanation: 'x', feedback: 'y', bandScore: 7 },
    coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'x', feedback: 'y', bandScore: 6 },
    lexicalResource: { title: 'Lexical Resource', explanation: 'x', feedback: 'y', bandScore: 6 },
    grammaticalRange: { title: 'Grammatical Range', explanation: 'x', feedback: 'y', bandScore: 6 },
  },
  mistakeAnalysis: [
    { original: 'People goes.', mistakeType: 'Agreement', criterion: 'grammaticalRange', explanation: 'Plural verb.', suggestion: 'People go.' },
    { original: 'Very big.', mistakeType: 'Collocation', criterion: 'lexicalResource', explanation: 'Formal word.', suggestion: 'Major.' },
  ],
  aiContentAnalysis: { likelihood: 'low' },
};

function setupApi(status = 'graded', overrides: Record<string, unknown> = {}) {
  get = vi.fn().mockImplementation((path: string) => {
    const id = /essays\/([^/?]+)/.exec(path)?.[1];
    if (id === 'essay-broken') return Promise.reject(new Error('Không tìm thấy bài.'));
    return Promise.resolve({
      id,
      status,
      task_type: 'task2',
      grading_tier: 'standard',
      essay_text: 'People goes. Very big.',
      instructor_note: 'Note cũ.',
      student: { student_code: 'HS-01', full_name: 'Học viên A' },
      feedback: { overall_band_score: 6.5, feedback_json: structuredClone({ ...FEEDBACK, ...overrides }) },
    });
  });
  patch = vi.fn().mockResolvedValue({ status: 'reviewed', is_manually_edited: true });
  post = vi.fn().mockResolvedValue({});
  Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  nav.params = new URLSearchParams({ essay_id: 'essay-open-1', from: 'queue' });
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    value: {
      SECTION_KEYS: {
        criteria: 'criteriaFeedback',
        overview: 'overallBandScoreSummary',
        trajectory: 'bandTrajectoryAnalysis',
        mistakes: 'mistakeAnalysis',
        recurring: 'recurringPatterns',
        lexical: 'lexicalAnalysis',
        'sentence-structure': 'sentenceStructureAnalysis',
        coherence: 'coherenceAnalysis',
        'idea-development': 'ideaDevelopmentAnalysis',
        counterargument: 'counterargumentAnalysis',
        improved: 'improvedEssay',
        'ai-content': 'aiContentAnalysis',
        'key-takeaways': 'keyTakeaways',
      },
      SECTION_RENDERERS: { overview: (v: unknown) => `<div>overview:${String(v)}</div>` },
      renderInstructorNote: (v: string) => `<div>note:${v}</div>`,
      emptyShape: (m: string) => `<div>${m}</div>`,
    },
  });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const section = (key: string) => document.getElementById(`section-${key}`) as HTMLElement;
const selectedTab = () => document.querySelector('.grade-tabs [aria-selected="true"]')?.id;
const warning = () => document.getElementById('alert-area')?.textContent ?? '';

async function openPage(status?: string, overrides?: Record<string, unknown>) {
  setupApi(status, overrides);
  const view = render(<AdminWritingGradeBehavior />);
  await screen.findByText('overview:Good structure.');
  return view;
}

function openSection(key: string) {
  fireEvent.click(within(section(key)).getByRole('button', { name: /^✏ Sửa/, hidden: true }));
}

function boxes(key: string) {
  return Array.from(section(key).querySelectorAll<HTMLTextAreaElement>('.section-edit textarea'));
}

function leaveIsAsked() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

const saveNext = () => fireEvent.click(document.getElementById('btn-save-next') as HTMLElement);
const saveAll = () => fireEvent.click(document.getElementById('btn-save') as HTMLElement);

type Kind = { name: string; key: string; tab: string; open: () => void; typed: string; sent: (body: any) => unknown; expected: unknown };
const AI_CONTENT = JSON.stringify({ likelihood: 'high' });
const KINDS: Kind[] = [
  {
    name: 'text box', key: 'overview', tab: 'tab-tongquan', typed: TYPED,
    open: () => openSection('overview'), sent: (body) => body.overallBandScoreSummary, expected: TYPED,
  },
  {
    name: 'JSON box', key: 'ai-content', tab: 'tab-baimau', typed: AI_CONTENT,
    open: () => openSection('ai-content'), sent: (body) => body.aiContentAnalysis, expected: { likelihood: 'high' },
  },
  {
    name: 'mistake card', key: 'mistakes', tab: 'tab-loi', typed: TYPED,
    open: () => {
      openSection('mistakes');
      fireEvent.click(within(section('mistakes')).getAllByRole('button', { name: 'Sửa', hidden: true })[0]);
    },
    sent: (body) => body.mistakeAnalysis[0].original, expected: TYPED,
  },
  {
    name: 'mistakes JSON', key: 'mistakes', tab: 'tab-loi', typed: '[]',
    open: () => {
      openSection('mistakes');
      fireEvent.click(within(section('mistakes')).getByRole('button', { name: 'Sửa JSON', hidden: true }));
    },
    sent: (body) => body.mistakeAnalysis, expected: [],
  },
  {
    name: 'takeaway lines', key: 'key-takeaways', tab: 'tab-baimau', typed: TYPED,
    open: () => openSection('key-takeaways'), sent: (body) => body.keyTakeaways.strengths, expected: [TYPED],
  },
];

describe('WRITING-GRADE-OPEN-EDIT-LOST-1 text typed in an open section', () => {
  it.each(KINDS)('$name: Lưu & bài kế sends nothing, warns, and keeps the text', async ({ key, tab, open, typed, sent, expected }) => {
    await openPage();
    open();
    fireEvent.change(boxes(key)[0], { target: { value: typed } });
    expect(leaveIsAsked()).toBe(true);
    // The section can sit in a tab that is not the one on screen.
    fireEvent.click(document.getElementById(tab === 'tab-tongquan' ? 'tab-loi' : 'tab-tongquan') as HTMLElement);

    saveNext();
    saveAll();
    expect(patch).not.toHaveBeenCalled();
    expect(warning()).toBe(DRAFT_WARNING);
    expect(selectedTab()).toBe(tab);
    expect(document.activeElement).toBe(boxes(key)[0]);
    expect(boxes(key)[0].value).toBe(typed);

    fireEvent.click(within(section(key)).getByRole('button', { name: 'Lưu vào draft' }));
    saveAll();
    expect(patch).toHaveBeenCalledTimes(1);
    expect(sent(patch.mock.calls[0][1])).toEqual(expected);
  });

  it.each(KINDS)('$name: opened without a change does not block saving or leaving', async ({ open }) => {
    await openPage();
    open();
    expect(leaveIsAsked()).toBe(false);
    saveAll();
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it('Hủy lets go of the text and saving works again', async () => {
    await openPage();
    openSection('overview');
    fireEvent.change(boxes('overview')[0], { target: { value: TYPED } });
    fireEvent.click(within(section('overview')).getByRole('button', { name: 'Hủy' }));
    expect(leaveIsAsked()).toBe(false);
    saveAll();
    expect(patch.mock.calls[0][1].overallBandScoreSummary).toBe('Good structure.');
  });

  it('a removed mistake card blocks too and brings the editor into view', async () => {
    await openPage();
    openSection('mistakes');
    fireEvent.click(within(section('mistakes')).getAllByRole('button', { name: 'Bỏ lỗi này', hidden: true })[0]);
    saveNext();
    expect(patch).not.toHaveBeenCalled();
    expect(selectedTab()).toBe('tab-loi');
    expect(section('mistakes').querySelector('.section-edit')?.contains(document.activeElement)).toBe(true);
  });

  it('opening another section or the note keeps the text typed in Tổng quan', async () => {
    await openPage();
    openSection('overview');
    fireEvent.change(boxes('overview')[0], { target: { value: TYPED } });

    openSection('instructor-note');
    expect(boxes('overview')[0].value).toBe(TYPED);
    expect(boxes('instructor-note')).toHaveLength(0);
    expect(warning()).toBe(DRAFT_WARNING);

    openSection('mistakes');
    expect(boxes('overview')[0].value).toBe(TYPED);
    expect(section('mistakes').querySelector('.section-edit')).toBeNull();
  });

  it('an unsaved note blocks with its own message until Lưu note', async () => {
    await openPage('reviewed');
    openSection('instructor-note');
    expect(leaveIsAsked()).toBe(false);
    fireEvent.change(boxes('instructor-note')[0], { target: { value: TYPED } });
    fireEvent.click(document.getElementById('tab-tongquan') as HTMLElement);

    fireEvent.click(document.getElementById('btn-deliver') as HTMLElement);
    expect(document.querySelector('dialog[open]')).toBeNull();
    saveNext();
    expect(patch).not.toHaveBeenCalled();
    expect(warning()).toBe(NOTE_WARNING);
    expect(selectedTab()).toBe('tab-baimau');
    expect(document.activeElement).toBe(boxes('instructor-note')[0]);
    // Pressing Sửa again must not put the old note back.
    openSection('instructor-note');
    expect(boxes('instructor-note')[0].value).toBe(TYPED);
    expect(leaveIsAsked()).toBe(true);

    fireEvent.click(within(section('instructor-note')).getByRole('button', { name: 'Lưu note' }));
    await screen.findByText(`note:${TYPED}`);
    expect(patch.mock.calls[0]).toEqual(['/admin/writing/essays/essay-open-1/instructor-note', { instructor_note: TYPED }]);
    expect(leaveIsAsked()).toBe(false);
    fireEvent.click(document.getElementById('btn-deliver') as HTMLElement);
    expect(document.querySelector('dialog[open]')).not.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('leaving is not asked about once the save has gone through', async () => {
    await openPage();
    openSection('overview');
    fireEvent.change(boxes('overview')[0], { target: { value: TYPED } });
    fireEvent.click(within(section('overview')).getByRole('button', { name: 'Lưu vào draft' }));
    // Lưu & bài kế leaves in the same tick as this toast.
    const asked: boolean[] = [];
    Object.defineProperty(window, 'showToast', {
      configurable: true,
      value: vi.fn(() => { asked.push(leaveIsAsked()); }),
    });
    saveAll();
    await waitFor(() => expect(asked).toEqual([false]));
  });

  it('after moving to another essay, leaving is not asked about the old one', async () => {
    const view = await openPage();
    openSection('overview');
    fireEvent.change(boxes('overview')[0], { target: { value: TYPED } });
    expect(leaveIsAsked()).toBe(true);

    nav.params = new URLSearchParams({ essay_id: 'essay-broken', from: 'queue' });
    view.rerender(<AdminWritingGradeBehavior />);
    await waitFor(() => expect(screen.getByText(/Không tìm thấy bài/)).toBeTruthy());
    expect(leaveIsAsked()).toBe(false);
  });
});

describe('WRITING-GRADE-MISTAKE-CARD-SWITCH-1 moving from mistake card A to card B', () => {
  const [A, B] = [
    { ...FEEDBACK.mistakeAnalysis[0], severity: 'high' },
    { ...FEEDBACK.mistakeAnalysis[1], severity: 'low' },
  ];
  const editor = () => within(section('mistakes').querySelector('.section-edit') as HTMLElement);
  const box = (label: string) => editor().getByLabelText(label) as HTMLTextAreaElement;
  const type = (label: string, value: string) => fireEvent.change(box(label), { target: { value } });
  // The open card hides its own "Sửa", so with A open the first one left is card B's.
  const edit = () => fireEvent.click(editor().getAllByRole('button', { name: 'Sửa' })[0]);

  async function openCardA(mistakes: unknown[] = [A, B]) {
    await openPage('graded', { mistakeAnalysis: mistakes });
    fireEvent.click(document.getElementById('tab-loi') as HTMLElement);
    openSection('mistakes');
    edit();
  }

  it('keeps the text typed in A and sends it, with the other fields of A untouched', async () => {
    await openCardA();
    type('Câu sửa', TYPED);
    edit();
    expect(box('Câu gốc').value).toBe(B.original);
    expect(editor().getByText(TYPED)).toBeTruthy();
    // Still not in the draft, so saving is still held back.
    saveAll();
    expect(patch).not.toHaveBeenCalled();

    fireEvent.click(editor().getByRole('button', { name: 'Lưu vào draft' }));
    saveAll();
    expect(patch.mock.calls[0][1].mistakeAnalysis).toEqual([{ ...A, suggestion: TYPED }, B]);
  });

  it('Hủy on B drops only the text of B; Hủy on the section drops both', async () => {
    await openCardA();
    type('Câu sửa', TYPED);
    edit();
    type('Câu sửa', 'Chữ của B.');
    fireEvent.click(editor().getAllByRole('button', { name: 'Hủy' })[0]);
    expect(editor().getByText(TYPED)).toBeTruthy();
    expect(editor().getByText(B.suggestion)).toBeTruthy();

    fireEvent.click(editor().getByRole('button', { name: 'Hủy' }));
    saveAll();
    expect(patch.mock.calls[0][1].mistakeAnalysis).toEqual([A, B]);
  });

  it.each([
    ['a missing required field', { ...A, explanation: '' }],
    ['a missing field without a box', { ...A, criterion: undefined }],
    ['a trailing space', { ...A, suggestion: 'People go. ' }],
  ])('A only looked at, with %s: B opens and nothing counts as changed', async (_name, card) => {
    await openCardA([card, B]);
    edit();
    expect(box('Câu gốc').value).toBe(B.original);
    expect(editor().queryByRole('alert')).toBeNull();
    expect(leaveIsAsked()).toBe(false);
    saveAll();
    expect(patch.mock.calls[0][1].mistakeAnalysis).toEqual([JSON.parse(JSON.stringify(card)), B]);
  });

  it('A with an emptied box stays open, says so, and gets the cursor in that box', async () => {
    await openCardA();
    type('Câu gốc', TYPED);
    type('Giải thích', '  ');
    edit();
    expect(box('Câu gốc').value).toBe(TYPED);
    expect(editor().getAllByRole('button', { name: 'Xong' })).toHaveLength(1);
    expect(editor().getAllByRole('alert')[0].textContent).toBe('Không thể lưu khi còn trống: Giải thích.');
    expect(document.activeElement).toBe(box('Giải thích'));
  });

  it.each([
    ['Loại lỗi', { ...A, mistakeType: '' }],
    ['Tiêu chí', { ...A, criterion: '' }],
  ])('A edited while its "%s" is missing stays open, names that field and is scrolled to', async (label, card) => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
    try {
      await openCardA([card, B]);
      type('Câu sửa', TYPED);
      edit();
      expect(box('Câu sửa').value).toBe(TYPED);
      expect(editor().getAllByRole('alert')[0].textContent).toBe(`Không thể lưu khi còn trống: ${label}.`);
      expect(scrolled.some((element) => element.contains(box('Câu sửa')))).toBe(true);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });
});
