// WR-GRADE-TAKEAWAYS-LINES-1 (item 287): Key takeaways as two line boxes.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-takeaways-1', from: 'queue' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'teacher@averlearning.test' }),
}));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

let patch: ReturnType<typeof vi.fn>;

const STRENGTHS_LABEL = 'Điểm mạnh (mỗi dòng một ý)';
const AREAS_LABEL = 'Cần cải thiện (mỗi dòng một ý)';
const EMPTY_WARNING = 'Học viên sẽ không thấy ý nào ở mục này';
const CLEAN = { strengths: ['Clear thesis', 'Good linking'], areasForImprovement: ['Articles'] };

function sampleFeedback(keyTakeaways: unknown) {
  return {
    overallBandScore: 6.5,
    overallBandScoreSummary: 'Good structure.',
    keyTakeaways,
    criteriaFeedback: {
      mainCriterion: { title: 'Task Response', explanation: 'x', feedback: 'y', bandScore: 7 },
      coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'x', feedback: 'y', bandScore: 6 },
      lexicalResource: { title: 'Lexical Resource', explanation: 'x', feedback: 'y', bandScore: 6 },
      grammaticalRange: { title: 'Grammatical Range', explanation: 'x', feedback: 'y', bandScore: 6 },
    },
    mistakeAnalysis: [{ original: 'He go', suggestion: 'He goes', explanation: 'Chia động từ', mistakeType: 'Grammar' }],
    improvedEssay: 'A better essay.',
  };
}

function setupApi(keyTakeaways: unknown) {
  const detail = {
    id: 'essay-takeaways-1',
    status: 'graded',
    task_type: 'task2',
    grading_tier: 'standard',
    essay_text: 'He go to school.',
    student: { student_code: 'HS-01', full_name: 'Học viên A' },
    feedback: { overall_band_score: 6.5, feedback_json: sampleFeedback(keyTakeaways) },
  };
  patch = vi.fn().mockResolvedValue({ essay_id: 'essay-takeaways-1', status: 'reviewed', is_manually_edited: true });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: vi.fn().mockResolvedValue(detail), patch, post: vi.fn().mockResolvedValue({}) },
  });
}

beforeEach(() => {
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    value: {
      SECTION_KEYS: {
        criteria: 'criteriaFeedback',
        overview: 'overallBandScoreSummary',
        trajectory: 'bandTrajectory',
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
      SECTION_RENDERERS: {
        overview: (v: unknown) => `<div>overview:${String(v)}</div>`,
      },
      renderInstructorNote: () => '',
      emptyShape: (m: string) => `<div>${m}</div>`,
    },
  });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openTakeaways(keyTakeaways: unknown) {
  setupApi(keyTakeaways);
  render(<AdminWritingGradeBehavior />);
  await screen.findByText(/^overview:/);
  fireEvent.click(screen.getByRole('tab', { name: /Bài mẫu tham khảo/ }));
  const section = document.getElementById('section-key-takeaways') as HTMLElement;
  fireEvent.click(within(section).getByRole('button', { name: /^✏ Sửa/ }));
  return document.getElementById('edit-key-takeaways') as HTMLElement;
}

function box(editor: HTMLElement, label: string) {
  return within(editor).getByLabelText(label) as HTMLTextAreaElement;
}

function saveAll() {
  fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
  return patch.mock.calls[0][1];
}

describe('WR-GRADE-TAKEAWAYS-LINES-1 Key takeaways', () => {
  it('opens two line boxes with the hint and a Sửa JSON link', async () => {
    const editor = await openTakeaways(CLEAN);
    expect(box(editor, STRENGTHS_LABEL).value).toBe('Clear thesis\nGood linking');
    expect(box(editor, AREAS_LABEL).value).toBe('Articles');
    expect(within(editor).getByText('Mỗi dòng một ý, không cần gõ gạch đầu dòng')).toBeTruthy();
    expect(within(editor).getByRole('button', { name: 'Sửa JSON' })).toBeTruthy();
    expect(within(editor).queryByLabelText(/Sửa JSON:/)).toBeNull();
  });

  it.each([
    ['extra spaces and blank items', { strengths: ['  Clear thesis  ', '', 'Good linking '], areasForImprovement: [' Articles'] }],
    ['null', null],
    ['a blind-grading redacted object', { strengths: ['[đã ẩn điểm] Clear thesis'], areasForImprovement: ['Cần đạt [đã ẩn điểm]', ' '], redacted: true }],
  ])('open then save without editing sends the input unchanged: %s', async (_name, input) => {
    const editor = await openTakeaways(input);
    fireEvent.click(within(editor).getByRole('button', { name: 'Lưu vào draft' }));
    const body = saveAll();
    expect(body).toHaveProperty('keyTakeaways');
    expect(body.keyTakeaways).toStrictEqual(input);
  });

  it('editing one line sends the right object and leaves other sections alone', async () => {
    const editor = await openTakeaways({ ...CLEAN, model_note: 'keep-me' });
    fireEvent.change(box(editor, AREAS_LABEL), { target: { value: '  Articles\n\n Verb tense  \n' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Lưu vào draft' }));
    const body = saveAll();
    expect(body.keyTakeaways).toStrictEqual({
      strengths: ['Clear thesis', 'Good linking'],
      areasForImprovement: ['Articles', 'Verb tense'],
      model_note: 'keep-me',
    });
    const { keyTakeaways: _sent, ...restSent } = body;
    const { keyTakeaways: _input, ...restInput } = sampleFeedback(null);
    expect(restSent).toStrictEqual(restInput);
  });

  it('Sửa JSON opens the JSON box with the same content', async () => {
    const editor = await openTakeaways(CLEAN);
    fireEvent.click(within(editor).getByRole('button', { name: 'Sửa JSON' }));
    const json = within(editor).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toStrictEqual(CLEAN);
    expect(within(editor).queryByLabelText(STRENGTHS_LABEL)).toBeNull();
    fireEvent.click(within(editor).getByRole('button', { name: 'Lưu vào draft' }));
    expect(saveAll().keyTakeaways).toStrictEqual(CLEAN);
  });

  it('Sửa JSON carries text typed in the boxes', async () => {
    const editor = await openTakeaways(CLEAN);
    fireEvent.change(box(editor, STRENGTHS_LABEL), { target: { value: 'New strength' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Sửa JSON' }));
    const json = within(editor).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toStrictEqual({ strengths: ['New strength'], areasForImprovement: ['Articles'] });
  });

  it('clearing a box warns, does not block saving, and sends []', async () => {
    const editor = await openTakeaways(CLEAN);
    expect(within(editor).queryByText(EMPTY_WARNING)).toBeNull();
    fireEvent.change(box(editor, STRENGTHS_LABEL), { target: { value: '' } });
    expect(within(editor).getByText(EMPTY_WARNING)).toBeTruthy();
    const save = within(editor).getByRole('button', { name: 'Lưu vào draft' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(saveAll().keyTakeaways).toStrictEqual({ strengths: [], areasForImprovement: ['Articles'] });
  });

  it('boxes that open empty (null) show no warning', async () => {
    const editor = await openTakeaways(null);
    expect(box(editor, STRENGTHS_LABEL).value).toBe('');
    expect(box(editor, AREAS_LABEL).value).toBe('');
    expect(within(editor).queryByText(EMPTY_WARNING)).toBeNull();
  });

  it.each([
    ['a list that is not an array', { strengths: 'Clear thesis', areasForImprovement: [] }],
    ['a non-string item', { strengths: ['A', 3], areasForImprovement: [] }],
    ['the snake_case key', { strengths: ['A'], areas_for_improvement: ['B'] }],
    ['an item with a line break', { strengths: ['A\nB'], areasForImprovement: [] }],
  ])('opens JSON directly for %s', async (_name, input) => {
    const editor = await openTakeaways(input);
    const json = within(editor).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toStrictEqual(input);
    expect(within(editor).queryByLabelText(STRENGTHS_LABEL)).toBeNull();
    expect(within(editor).queryByLabelText(AREAS_LABEL)).toBeNull();
  });

  it('Hủy drops the typed text', async () => {
    const editor = await openTakeaways(CLEAN);
    fireEvent.change(box(editor, STRENGTHS_LABEL), { target: { value: 'Dropped' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Hủy' }));
    const section = document.getElementById('section-key-takeaways') as HTMLElement;
    fireEvent.click(within(section).getByRole('button', { name: /^✏ Sửa/ }));
    const reopened = document.getElementById('edit-key-takeaways') as HTMLElement;
    expect(box(reopened, STRENGTHS_LABEL).value).toBe('Clear thesis\nGood linking');
  });
});
