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

async function openAdvanced() {
  render(<AdminWritingGradeBehavior />);
  await screen.findByText(/^coherence:/);
  fireEvent.click(screen.getByRole('tab', { name: /Phân tích nâng cao/ }));
}

function openSection(key: string) {
  const section = document.getElementById(`section-${key}`) as HTMLElement;
  fireEvent.click(within(section).getByRole('button', { name: /^✏ Sửa/ }));
  return document.getElementById(`edit-${key}`) as HTMLElement;
}

describe('WR-GRADE-SENTENCE-STRUCTURE-FORM-1 Cấu trúc câu', () => {
  it('1.5c shape opens a form: one edited box is sent, read-only numbers and other keys unchanged', async () => {
    setupApi();
    await openAdvanced();
    const ss = openSection('sentence-structure');
    expect(within(ss).getByRole('button', { name: 'Sửa JSON' })).toBeTruthy();
    expect(within(ss).getByText(/run-on \(3\)/)).toBeTruthy();
    expect(within(ss).getByText(/low/)).toBeTruthy();
    fireEvent.change(within(ss).getByLabelText('Vì sao'), { target: { value: ' Nối ý mượt. ' } });
    fireEvent.click(within(ss).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].sentenceStructureAnalysis).toEqual({
      ...PHASE15C,
      focus_theme: { ...PHASE15C.focus_theme, why: 'Nối ý mượt.' },
    });
  });

  it('1.5c: emptying a box is blocked and nothing is saved', async () => {
    setupApi();
    await openAdvanced();
    const ss = openSection('sentence-structure');
    fireEvent.change(within(ss).getByLabelText('Tóm tắt'), { target: { value: '   ' } });
    fireEvent.click(within(ss).getByRole('button', { name: 'Lưu vào draft' }));
    expect(within(ss).getByRole('alert').textContent).toContain('Tóm tắt');
    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    expect(patch).not.toHaveBeenCalled();
  });

  it('legacy sentenceUpgrades shape opens cards; other shapes keep the JSON editor', async () => {
    setupApi({ sentenceStructureAnalysis: LEGACY });
    await openAdvanced();
    const ss = openSection('sentence-structure');
    expect(within(ss).getByText('Đang giữ 1/1 câu')).toBeTruthy();
    expect(within(ss).getByRole('button', { name: 'Bỏ câu này' })).toBeTruthy();
    expect(within(ss).getByRole('button', { name: 'Sửa JSON' })).toBeTruthy();

    cleanup();
    setupApi({ sentenceStructureAnalysis: { foo: 'bar' } });
    await openAdvanced();
    const section = document.getElementById('section-sentence-structure') as HTMLElement;
    expect(within(section).getByRole('button', { name: '✏ Sửa JSON' })).toBeTruthy();
    const odd = openSection('sentence-structure');
    expect((within(odd).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement).value).toContain('bar');
  });

  it('a form with unsaved text blocks Lưu & duyệt like the cards do', async () => {
    setupApi();
    await openAdvanced();
    const ss = openSection('sentence-structure');
    fireEvent.change(within(ss).getByLabelText('Vì sao'), { target: { value: 'Khác.' } });
    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByText(/còn thay đổi chưa đưa vào draft/)).toBeTruthy();
  });
});
