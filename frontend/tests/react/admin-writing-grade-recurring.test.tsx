import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-analysis-1', from: 'queue' }));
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

const IDEA = [
  {
    paragraph: 2,
    originalIdea: 'Technology helps students.',
    issue: 'Ý chưa phát triển.',
    explanation: 'Thiếu ví dụ.',
    suggestion: { instruction: 'Thêm ví dụ.', example: 'For instance...' },
    aiTag: 'keep-me',
  },
  {
    paragraph: 3,
    originalIdea: 'Cities are crowded.',
    issue: 'Lạc đề.',
    explanation: 'Không liên quan.',
    suggestion: { instruction: 'Bám đề.' },
  },
];
const RECURRING = {
  summary: 'Lỗi mạo từ giảm.',
  improvements: ['Dùng mạo từ đúng hơn'],
  stillRecurring: ['Thì quá khứ', 'Chia động từ'],
  model_note: 'keep-me',
};
const PHASE15C = {
  summary: 'Câu còn đơn giản.',
  common_issues: [{ pattern: 'run-on', count: 3, examples: ['a'] }],
  complexity_indicator: 'low',
  current_essay_observation: 'Nhiều câu đơn.',
  focus_theme: { title: 'Mệnh đề quan hệ', why: 'Nối ý.', this_week_practice: 'Viết 5 câu.' },
  model_note: 'keep-me',
};
const LEGACY = {
  sentenceUpgrades: [
    { original: 'I think it good.', rewritten: 'I believe it is good.', explanation: 'Thiếu động từ.' },
  ],
};
const LEXICAL = {
  wordsToUpgrade: [
    { original: 'good', context: 'a good idea', suggestions: ['beneficial', 'advantageous'], category: 'adjective', aiNote: 'keep-me' },
    { original: 'big', context: 'a big problem', suggestions: [], category: 'adjective' },
  ],
  outerKey: 'kept',
};
const COHERENCE = [
  { location: 'Đoạn 1', issue: 'Thiếu từ nối.', explanation: 'Nhảy ý.', suggestion: { instruction: 'Dùng However.', example: 'However, ...' } },
];

function sampleFeedback(overrides: Record<string, unknown> = {}) {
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
    mistakeAnalysis: [],
    coherenceAnalysis: COHERENCE,
    lexicalAnalysis: LEXICAL,
    sentenceStructureAnalysis: PHASE15C,
    recurringPatterns: RECURRING,
    ideaDevelopmentAnalysis: IDEA,
    ...overrides,
  };
}

function setupApi(overrides: Record<string, unknown> = {}, status = 'graded') {
  const detail = {
    id: 'essay-analysis-1',
    status,
    task_type: 'task2',
    grading_tier: 'standard',
    essay_text: 'Technology helps students. Cities are crowded.',
    student: { student_code: 'HS-01', full_name: 'Học viên A' },
    feedback: { overall_band_score: 6.5, feedback_json: sampleFeedback(overrides) },
  };
  get = vi.fn().mockResolvedValue(detail);
  patch = vi.fn().mockResolvedValue({ essay_id: 'essay-analysis-1', status: 'reviewed', is_manually_edited: true });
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
        coherence: (v: unknown) => Array.isArray(v) ? `<div>coherence:${v.length}</div>` : '<div>coherence:none</div>',
        'idea-development': (v: unknown) => Array.isArray(v) ? `<div>idea:${v.length}</div>` : '<div>idea:none</div>',
        recurring: (v: any) => `<div>rec:${v ? 'yes' : 'none'}</div>`,
        'sentence-structure': (v: any) => `<div>ss:${v && typeof v === 'object' ? Object.keys(v).length : 'none'}</div>`,
        lexical: (v: any) => Array.isArray(v?.wordsToUpgrade) ? `<div>lexical:${v.wordsToUpgrade.length}</div>` : '<div>lexical:none</div>',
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

async function openLoi() {
  render(<AdminWritingGradeBehavior />);
  await screen.findByText(/^rec:/);
  fireEvent.click(screen.getByRole('tab', { name: /Nhận xét lỗi/ }));
}

function openSection(key: string) {
  const section = document.getElementById(`section-${key}`) as HTMLElement;
  fireEvent.click(within(section).getByRole('button', { name: /^✏ Sửa/ }));
  return document.getElementById(`edit-${key}`) as HTMLElement;
}

describe('WR-GRADE-RECURRING-FORM-1 Lỗi lặp lại', () => {
  it('edits, adds and drops lines; sends trimmed string arrays and keeps other keys', async () => {
    setupApi();
    await openLoi();
    const rec = openSection('recurring');
    expect(within(rec).getByRole('button', { name: 'Sửa JSON' })).toBeTruthy();
    fireEvent.change(within(rec).getByLabelText('Đã tiến bộ dòng 1'), { target: { value: '  Dùng mạo từ đúng hẳn ' } });
    fireEvent.click(within(rec).getByRole('button', { name: '+ Thêm dòng: Đã tiến bộ' }));
    fireEvent.change(within(rec).getByLabelText('Đã tiến bộ dòng 2'), { target: { value: 'Câu ghép rõ hơn' } });
    fireEvent.click(within(rec).getByRole('button', { name: 'Bỏ dòng 1: Vẫn lặp lại' }));
    expect(within(rec).getByText('Đã bỏ dòng: "Thì quá khứ"')).toBeTruthy();
    fireEvent.click(within(rec).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].recurringPatterns).toEqual({
      ...RECURRING,
      improvements: ['Dùng mạo từ đúng hẳn', 'Câu ghép rõ hơn'],
      stillRecurring: ['Chia động từ'],
    });
  });

  it('drop then Hoàn tác restores the line and saves the original unchanged', async () => {
    setupApi();
    await openLoi();
    const rec = openSection('recurring');
    fireEvent.click(within(rec).getByRole('button', { name: 'Bỏ dòng 1: Vẫn lặp lại' }));
    fireEvent.click(within(rec).getByRole('button', { name: 'Hoàn tác' }));
    expect((within(rec).getByLabelText('Vẫn lặp lại dòng 1') as HTMLInputElement).value).toBe('Thì quá khứ');
    fireEvent.click(within(rec).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    expect(patch.mock.calls[0][1].recurringPatterns).toEqual(RECURRING);
  });

  it('form edits carried into Sửa JSON stay pending until Lưu vào draft', async () => {
    setupApi();
    await openLoi();
    const rec = openSection('recurring');
    fireEvent.change(within(rec).getByLabelText('Tóm tắt'), { target: { value: 'Tóm tắt mới.' } });
    fireEvent.click(within(rec).getByRole('button', { name: 'Sửa JSON' }));
    const edit = document.getElementById('edit-recurring') as HTMLElement;
    expect((within(edit).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement).value).toContain('Tóm tắt mới.');
    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByText(/còn thay đổi chưa đưa vào draft/)).toBeTruthy();
    fireEvent.click(within(edit).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].recurringPatterns).toEqual({ ...RECURRING, summary: 'Tóm tắt mới.' });
  });

  it('stillRecurring as a string or dict keeps the JSON editor', async () => {
    for (const still of ['Thì quá khứ', { pattern: 'tense' }]) {
      setupApi({ recurringPatterns: { ...RECURRING, stillRecurring: still } });
      await openLoi();
      const section = document.getElementById('section-recurring') as HTMLElement;
      expect(within(section).getByRole('button', { name: '✏ Sửa JSON' })).toBeTruthy();
      const rec = openSection('recurring');
      expect(within(rec).queryByRole('button', { name: /Thêm dòng/ })).toBeNull();
      expect((within(rec).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement).value).toContain('Lỗi mạo từ giảm.');
      cleanup();
    }
  });
});
