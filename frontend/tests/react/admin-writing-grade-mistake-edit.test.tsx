import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-mistakes-1', from: 'queue' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'teacher@averlearning.test' }),
}));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

let get: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

function sampleFeedback(mistakesOverride?: unknown) {
  return {
    overallBandScore: 6.5,
    overallBandScoreSummary: 'Good structure.',
    keyTakeaways: { strengths: ['Clear thesis'], areasForImprovement: ['Grammar'] },
    criteriaFeedback: {
      mainCriterion: { title: 'Task Response', explanation: 'x', feedback: 'y', bandScore: 7 },
      coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'x', feedback: 'y', bandScore: 6 },
      lexicalResource: { title: 'Lexical Resource', explanation: 'x', feedback: 'y', bandScore: 6 },
      grammaticalRange: { title: 'Grammatical Range', explanation: 'x', feedback: 'y', bandScore: 6 },
    },
    mistakeAnalysis: mistakesOverride !== undefined ? mistakesOverride : [
      {
        original: 'People goes to school.',
        mistakeType: 'Agreement',
        explanation: 'Use plural verb.',
        suggestion: 'People go to school.',
        criterion: 'grammaticalRange',
        severity: 'high',
        extraNote: 'keep-this-extra-key',
      },
      {
        original: 'Very big problem.',
        mistakeType: 'Collocation',
        explanation: 'Use formal adjective.',
        suggestion: 'Major issue.',
        criterion: 'lexicalResource',
        severity: 'medium',
      },
      {
        original: 'Because it rains.',
        mistakeType: 'Fragment',
        explanation: 'Complete the clause.',
        suggestion: 'Because it rains, traffic slows.',
        criterion: 'grammaticalRange',
        severity: 'low',
      },
    ],
    sentenceRewrites: [
      { original_sentence: 'People goes.', rewritten_sentence: 'People go.', mistakes_addressed: [0, 2] },
    ],
  };
}

function setupApi(feedbackOverride?: unknown) {
  const detail = {
    id: 'essay-mistakes-1',
    status: 'graded',
    task_type: 'task2',
    grading_tier: 'standard',
    essay_text: 'People goes to school. Very big problem. Because it rains.',
    student: { student_code: 'HS-01', full_name: 'Học viên A' },
    feedback: {
      overall_band_score: 6.5,
      feedback_json: sampleFeedback(feedbackOverride),
    },
  };
  get = vi.fn().mockResolvedValue(detail);
  patch = vi.fn().mockResolvedValue({ essay_id: 'essay-mistakes-1', status: 'reviewed', is_manually_edited: true });
  post = vi.fn().mockResolvedValue({});
  Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });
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
        mistakes: (v: unknown) => Array.isArray(v) ? `<div>count:${v.length}</div>` : '<div>empty</div>',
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

describe('WR-GRADE-MISTAKE-EDIT-1 inline mistake cards editor', () => {
  it('supports card removal with undo, saves N-1 cards to draft + PATCH, and shifts sentenceRewrites', async () => {
    setupApi();
    render(<AdminWritingGradeBehavior />);

    await screen.findByText('count:3');
    fireEvent.click(screen.getByRole('tab', { name: /Nhận xét lỗi/ }));
    const mistakesSection = document.getElementById('section-mistakes') as HTMLElement;
    fireEvent.click(within(mistakesSection).getByRole('button', { name: /Sửa/ }));

    const editor = document.getElementById('edit-mistakes') as HTMLElement;
    expect(within(editor).getByText('Đang giữ 3/3 lỗi')).toBeTruthy();

    const removeButtons = within(editor).getAllByRole('button', { name: 'Bỏ lỗi này' });
    fireEvent.click(removeButtons[0]);
    expect(within(editor).getByText('Đang giữ 2/3 lỗi')).toBeTruthy();

    fireEvent.click(within(editor).getByRole('button', { name: 'Hoàn tác' }));
    expect(within(editor).getByText('Đang giữ 3/3 lỗi')).toBeTruthy();

    fireEvent.click(within(editor).getAllByRole('button', { name: 'Bỏ lỗi này' })[0]);
    expect(within(editor).getByText('Đang giữ 2/3 lỗi')).toBeTruthy();
    fireEvent.click(within(editor).getByRole('button', { name: 'Lưu vào draft' }));

    expect(screen.getByText('count:2')).toBeTruthy();
    const saveBtn = screen.getByRole('button', { name: '💾 Lưu & duyệt *' });
    fireEvent.click(saveBtn);

    expect(patch).toHaveBeenCalledTimes(1);
    const body = patch.mock.calls[0][1];
    expect(body.mistakeAnalysis).toHaveLength(2);
    expect(body.mistakeAnalysis[0].original).toBe('Very big problem.');
    expect(body.sentenceRewrites[0].mistakes_addressed).toEqual([1]);
  });

  it('edits original/suggestion/explanation inline, preserves mistakeType/criterion/extra keys, and blocks empty required fields on the card', async () => {
    setupApi();
    render(<AdminWritingGradeBehavior />);

    await screen.findByText('count:3');
    fireEvent.click(screen.getByRole('tab', { name: /Nhận xét lỗi/ }));
    const mistakesSection = document.getElementById('section-mistakes') as HTMLElement;
    fireEvent.click(within(mistakesSection).getByRole('button', { name: /Sửa/ }));

    const editor = document.getElementById('edit-mistakes') as HTMLElement;
    fireEvent.click(within(editor).getAllByRole('button', { name: 'Sửa' })[0]);

    const suggestionInput = within(editor).getByLabelText('Câu sửa') as HTMLTextAreaElement;
    fireEvent.change(suggestionInput, { target: { value: '   ' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Xong' }));

    const alertEl = within(editor).getAllByRole('alert')[0];
    expect(alertEl.textContent).toContain('Câu sửa');

    fireEvent.change(suggestionInput, { target: { value: 'Many students go to school.' } });
    fireEvent.change(within(editor).getByLabelText('Giải thích'), { target: { value: 'Revised explanation.' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Xong' }));
    fireEvent.click(within(editor).getByRole('button', { name: 'Lưu vào draft' }));

    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    const savedFirst = patch.mock.calls[0][1].mistakeAnalysis[0];
    expect(savedFirst.suggestion).toBe('Many students go to school.');
    expect(savedFirst.explanation).toBe('Revised explanation.');
    expect(savedFirst.mistakeType).toBe('Agreement');
    expect(savedFirst.criterion).toBe('grammaticalRange');
    expect(savedFirst.extraNote).toBe('keep-this-extra-key');
  });

  it('allows switching to Sửa JSON, saves [] when all cards removed, and falls back to JSON for non-array values', async () => {
    setupApi();
    render(<AdminWritingGradeBehavior />);

    await screen.findByText('count:3');
    fireEvent.click(screen.getByRole('tab', { name: /Nhận xét lỗi/ }));
    const mistakesSection = document.getElementById('section-mistakes') as HTMLElement;
    fireEvent.click(within(mistakesSection).getByRole('button', { name: /Sửa/ }));

    let editor = document.getElementById('edit-mistakes') as HTMLElement;
    for (const btn of within(editor).getAllByRole('button', { name: 'Bỏ lỗi này' })) {
      fireEvent.click(btn);
    }
    expect(within(editor).getByText(/danh sách rỗng/)).toBeTruthy();

    fireEvent.click(within(editor).getByRole('button', { name: 'Sửa JSON' }));
    const textarea = within(editor).getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('[]');
    fireEvent.click(within(editor).getByRole('button', { name: 'Lưu vào draft' }));

    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].mistakeAnalysis).toEqual([]);

    cleanup();
    setupApi({ invalidShape: true });
    render(<AdminWritingGradeBehavior />);
    await screen.findByText('empty');
    fireEvent.click(screen.getByRole('tab', { name: /Nhận xét lỗi/ }));
    const sec = document.getElementById('section-mistakes') as HTMLElement;
    fireEvent.click(within(sec).getByRole('button', { name: /Sửa JSON/ }));
    editor = document.getElementById('edit-mistakes') as HTMLElement;
    expect((within(editor).getByRole('textbox') as HTMLTextAreaElement).value).toContain('invalidShape');
  });

  it('resolves active inline card edits before switching to Sửa JSON, and blocks switching on validation failure without losing input', async () => {
    setupApi();
    render(<AdminWritingGradeBehavior />);

    await screen.findByText('count:3');
    fireEvent.click(screen.getByRole('tab', { name: /Nhận xét lỗi/ }));
    const mistakesSection = document.getElementById('section-mistakes') as HTMLElement;
    fireEvent.click(within(mistakesSection).getByRole('button', { name: /Sửa/ }));

    const editor = document.getElementById('edit-mistakes') as HTMLElement;
    fireEvent.click(within(editor).getAllByRole('button', { name: 'Sửa' })[0]);

    const suggestionInput = within(editor).getByLabelText('Câu sửa') as HTMLTextAreaElement;
    const explanationInput = within(editor).getByLabelText('Giải thích') as HTMLTextAreaElement;

    // 1. Validation failure when clicking Sửa JSON directly: keeps card editor open with alert and typed values.
    fireEvent.change(suggestionInput, { target: { value: '   ' } });
    fireEvent.change(explanationInput, { target: { value: 'Draft explanation kept on validation error.' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Sửa JSON' }));

    expect(within(editor).queryByLabelText(/Sửa JSON:/)).toBeNull();
    expect(within(editor).getAllByRole('alert')[0].textContent).toContain('Câu sửa');
    expect((within(editor).getByLabelText('Giải thích') as HTMLTextAreaElement).value).toBe('Draft explanation kept on validation error.');

    // 2. Valid inline edit without clicking Xong -> clicking Sửa JSON preserves updated Câu sửa in JSON textarea.
    fireEvent.change(within(editor).getByLabelText('Câu sửa'), { target: { value: 'Many students attend school.' } });
    fireEvent.click(within(editor).getByRole('button', { name: 'Sửa JSON' }));

    const jsonBox = within(editor).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement;
    const parsed = JSON.parse(jsonBox.value);
    expect(parsed[0].suggestion).toBe('Many students attend school.');
    expect(parsed[0].explanation).toBe('Draft explanation kept on validation error.');
  });
});
