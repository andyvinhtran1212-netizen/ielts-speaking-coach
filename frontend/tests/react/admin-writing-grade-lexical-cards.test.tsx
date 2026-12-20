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

describe('WR-GRADE-LEXICAL-CARDS-1 Lexical cards', () => {
  it('shows one card per word with Sửa / Bỏ từ này and keeps the Sửa JSON button', async () => {
    setupApi();
    await openAdvanced();
    const lexical = openSection('lexical');
    expect(within(lexical).getByText('Đang giữ 2/2 từ')).toBeTruthy();
    expect(within(lexical).getAllByRole('button', { name: 'Bỏ từ này' })).toHaveLength(2);
    expect(within(lexical).getByRole('button', { name: 'Sửa JSON' })).toBeTruthy();
    expect(within(lexical).getByText('beneficial, advantageous')).toBeTruthy();
  });

  it('edits suggestions one per line and sends them trimmed, other keys kept', async () => {
    setupApi();
    await openAdvanced();
    const lexical = openSection('lexical');
    fireEvent.click(within(lexical).getAllByRole('button', { name: 'Sửa' })[0]);
    fireEvent.change(within(lexical).getByLabelText(/Gợi ý/), { target: { value: ' favourable \n\n worthwhile ' } });
    fireEvent.click(within(lexical).getByRole('button', { name: 'Xong' }));
    fireEvent.click(within(lexical).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].lexicalAnalysis).toEqual({
      ...LEXICAL,
      wordsToUpgrade: [{ ...LEXICAL.wordsToUpgrade[0], suggestions: ['favourable', 'worthwhile'] }, LEXICAL.wordsToUpgrade[1]],
    });
  });

  it('an edited card with no suggestion is blocked; an untouched old card with [] is not', async () => {
    setupApi();
    await openAdvanced();
    const lexical = openSection('lexical');
    fireEvent.click(within(lexical).getAllByRole('button', { name: 'Sửa' })[1]);
    fireEvent.change(within(lexical).getByLabelText('Ngữ cảnh *'), { target: { value: 'a big issue' } });
    fireEvent.click(within(lexical).getByRole('button', { name: 'Xong' }));
    expect(within(lexical).getAllByRole('alert')[0].textContent).toContain('Gợi ý');
    // Hủy on the card form (the first Hủy) drops the half-made change.
    fireEvent.click(within(lexical).getAllByRole('button', { name: 'Hủy' })[0]);
    fireEvent.click(within(lexical).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0][1].lexicalAnalysis).toEqual(LEXICAL);
  });

  it('dropping every word saves { wordsToUpgrade: [] } with the outer keys', async () => {
    setupApi();
    await openAdvanced();
    const lexical = openSection('lexical');
    for (const btn of within(lexical).getAllByRole('button', { name: 'Bỏ từ này' })) fireEvent.click(btn);
    fireEvent.click(within(lexical).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].lexicalAnalysis).toEqual({ wordsToUpgrade: [], outerKey: 'kept' });
  });

  it('Sửa JSON from cards shows the whole section object; odd shapes and null keep the JSON editor', async () => {
    setupApi();
    await openAdvanced();
    const lexical = openSection('lexical');
    fireEvent.click(within(lexical).getByRole('button', { name: 'Sửa JSON' }));
    expect(JSON.parse((within(lexical).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement).value)).toEqual(LEXICAL);

    cleanup();
    setupApi({ lexicalAnalysis: { wordsToUpgrade: [{ original: 'good', context: 'x', suggestions: 'better', category: 'adj' }] } });
    await openAdvanced();
    const odd = document.getElementById('section-lexical') as HTMLElement;
    expect(within(odd).getByRole('button', { name: '✏ Sửa JSON' })).toBeTruthy();
    const oddEditor = openSection('lexical');
    expect(within(oddEditor).queryByRole('button', { name: 'Bỏ từ này' })).toBeNull();
    expect((within(oddEditor).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement).value).toContain('better');

    cleanup();
    setupApi({ lexicalAnalysis: null });
    await openAdvanced();
    const nullEditor = openSection('lexical');
    expect((within(nullEditor).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement).value).toBe('');
  });
});
