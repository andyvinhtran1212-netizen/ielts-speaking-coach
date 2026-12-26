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

describe('WR-GRADE-COHERENCE-IDEA-CARDS-1 Coherence / Idea Development cards', () => {
  it('shows cards with Sửa / Bỏ ý này and the Sửa JSON button in both sections', async () => {
    setupApi();
    await openAdvanced();

    const coherence = openSection('coherence');
    expect(within(coherence).getByText('Đang giữ 1/1 ý')).toBeTruthy();
    expect(within(coherence).getAllByRole('button', { name: 'Bỏ ý này' })).toHaveLength(1);
    expect(within(coherence).getByRole('button', { name: 'Sửa JSON' })).toBeTruthy();
    expect(within(coherence).queryByLabelText(/Sửa JSON:/)).toBeNull();
    fireEvent.click(within(coherence).getByRole('button', { name: 'Hủy' }));

    const idea = openSection('idea-development');
    expect(within(idea).getByText('Đang giữ 2/2 ý')).toBeTruthy();
    expect(within(idea).getAllByRole('button', { name: 'Bỏ ý này' })).toHaveLength(2);
    expect(within(idea).getByText('Đoạn 2')).toBeTruthy();
    expect(within(idea).getByRole('button', { name: 'Sửa JSON' })).toBeTruthy();
  });

  it('edits an idea card, blocks a space-only required field, keeps paragraph and extra keys, and drop + undo keeps order', async () => {
    setupApi();
    await openAdvanced();
    const idea = openSection('idea-development');

    fireEvent.click(within(idea).getAllByRole('button', { name: 'Bỏ ý này' })[0]);
    expect(within(idea).getByText('Đang giữ 1/2 ý')).toBeTruthy();
    fireEvent.click(within(idea).getByRole('button', { name: 'Hoàn tác' }));
    expect(within(idea).getByText('Đang giữ 2/2 ý')).toBeTruthy();

    fireEvent.click(within(idea).getAllByRole('button', { name: 'Sửa' })[0]);
    fireEvent.change(within(idea).getByLabelText('Vấn đề *'), { target: { value: '   ' } });
    fireEvent.click(within(idea).getByRole('button', { name: 'Xong' }));
    expect(within(idea).getAllByRole('alert')[0].textContent).toContain('Vấn đề');

    fireEvent.change(within(idea).getByLabelText('Vấn đề *'), { target: { value: '  Ý cần ví dụ.  ' } });
    fireEvent.click(within(idea).getByRole('button', { name: 'Xong' }));
    fireEvent.click(within(idea).getByRole('button', { name: 'Lưu vào draft' }));

    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch).toHaveBeenCalledTimes(1);
    const saved = patch.mock.calls[0][1];
    expect(saved.ideaDevelopmentAnalysis).toEqual([
      { ...IDEA[0], issue: 'Ý cần ví dụ.' },
      IDEA[1],
    ]);
    expect(saved.ideaDevelopmentAnalysis[0].paragraph).toBe(2);
    expect(saved.coherenceAnalysis).toEqual(COHERENCE);
  });

  it('opening card B while card A is open commits a valid A first', async () => {
    setupApi();
    await openAdvanced();
    const idea = openSection('idea-development');

    fireEvent.click(within(idea).getAllByRole('button', { name: 'Sửa' })[0]);
    fireEvent.change(within(idea).getByLabelText('Giải thích *'), { target: { value: 'Giải thích mới cho A.' } });
    // Card A's own buttons are hidden while it is open, so the only "Sửa" left is card B's.
    fireEvent.click(within(idea).getByRole('button', { name: 'Sửa' }));
    expect((within(idea).getByLabelText('Ý gốc *') as HTMLTextAreaElement).value).toBe('Cities are crowded.');
    fireEvent.click(within(idea).getByRole('button', { name: 'Xong' }));
    fireEvent.click(within(idea).getByRole('button', { name: 'Lưu vào draft' }));

    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].ideaDevelopmentAnalysis).toEqual([
      { ...IDEA[0], explanation: 'Giải thích mới cho A.' },
      IDEA[1],
    ]);
  });

  it('opening card B while card A is invalid keeps A open with its error and typed text', async () => {
    setupApi();
    await openAdvanced();
    const idea = openSection('idea-development');

    fireEvent.click(within(idea).getAllByRole('button', { name: 'Sửa' })[0]);
    fireEvent.change(within(idea).getByLabelText('Ý gốc *'), { target: { value: '   ' } });
    fireEvent.change(within(idea).getByLabelText('Giải thích *'), { target: { value: 'Đang gõ dở.' } });
    fireEvent.click(within(idea).getByRole('button', { name: 'Sửa' }));

    expect(within(idea).getAllByRole('button', { name: 'Xong' })).toHaveLength(1);
    expect(within(idea).getAllByRole('alert')[0].textContent).toContain('Ý gốc');
    expect((within(idea).getByLabelText('Ý gốc *') as HTMLTextAreaElement).value).toBe('   ');
    expect((within(idea).getByLabelText('Giải thích *') as HTMLTextAreaElement).value).toBe('Đang gõ dở.');

    fireEvent.click(within(idea).getByRole('button', { name: 'Lưu vào draft' }));
    expect(patch).not.toHaveBeenCalled();
    // The editor stays open with the error; nothing reached the draft.
    expect(within(idea).getByRole('button', { name: 'Lưu vào draft' })).toBeTruthy();
    expect(within(idea).getAllByRole('alert')[0].textContent).toContain('Ý gốc');
    expect(screen.queryByRole('button', { name: '💾 Lưu & duyệt *' })).toBeNull();
  });

  it('refuses to open another section while Coherence cards hold unsaved changes (typing, then after Xong)', async () => {
    setupApi();
    await openAdvanced();
    const coherence = openSection('coherence');

    // 1. Still typing in the card.
    fireEvent.click(within(coherence).getByRole('button', { name: 'Sửa' }));
    fireEvent.change(within(coherence).getByLabelText('Vấn đề *'), { target: { value: 'Thiếu từ nối giữa đoạn.' } });
    openSection('idea-development');
    expect(screen.getByText(/còn thay đổi chưa đưa vào draft/)).toBeTruthy();
    expect(document.getElementById('edit-idea-development')).toBeNull();
    expect((within(document.getElementById('edit-coherence') as HTMLElement).getByLabelText('Vấn đề *') as HTMLTextAreaElement).value)
      .toBe('Thiếu từ nối giữa đoạn.');

    // 2. After Xong but before Lưu vào draft.
    fireEvent.click(within(coherence).getByRole('button', { name: 'Xong' }));
    openSection('idea-development');
    expect(document.getElementById('edit-idea-development')).toBeNull();
    expect(within(document.getElementById('edit-coherence') as HTMLElement).getByText('Thiếu từ nối giữa đoạn.', { exact: false })).toBeTruthy();

    // 3. Lưu vào draft, go to Idea, come back: the change is there.
    fireEvent.click(within(coherence).getByRole('button', { name: 'Lưu vào draft' }));
    const idea = openSection('idea-development');
    expect(within(idea).getByText('Đang giữ 2/2 ý')).toBeTruthy();
    fireEvent.click(within(idea).getByRole('button', { name: 'Hủy' }));
    const back = openSection('coherence');
    expect(within(back).getByText('Thiếu từ nối giữa đoạn.', { exact: false })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].coherenceAnalysis).toEqual([{ ...COHERENCE[0], issue: 'Thiếu từ nối giữa đoạn.' }]);
  });

  it('Hủy discards the card changes explicitly and then lets another section open', async () => {
    setupApi();
    await openAdvanced();
    const coherence = openSection('coherence');
    fireEvent.click(within(coherence).getByRole('button', { name: 'Bỏ ý này' }));
    openSection('idea-development');
    expect(document.getElementById('edit-idea-development')).toBeNull();
    openSection('coherence');
    expect(within(document.getElementById('edit-coherence') as HTMLElement).getByText('Đang giữ 0/1 ý')).toBeTruthy();

    fireEvent.click(within(coherence).getByRole('button', { name: 'Hủy' }));
    const idea = openSection('idea-development');
    expect(within(idea).getByText('Đang giữ 2/2 ý')).toBeTruthy();
    fireEvent.click(within(idea).getByRole('button', { name: 'Hủy' }));
    expect(within(openSection('coherence')).getByText('Đang giữ 1/1 ý')).toBeTruthy();
  });

  it('Lưu & duyệt and Lưu & bài kế send nothing while a card holds changes, then send the new content after Lưu vào draft', async () => {
    setupApi();
    await openAdvanced();
    const idea = openSection('idea-development');
    fireEvent.click(within(idea).getAllByRole('button', { name: 'Sửa' })[0]);
    fireEvent.change(within(idea).getByLabelText('Vấn đề *'), { target: { value: 'Nội dung mới.' } });

    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    fireEvent.click(document.getElementById('btn-save-next') as HTMLElement);
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByText(/còn thay đổi chưa đưa vào draft/)).toBeTruthy();

    fireEvent.click(within(idea).getByRole('button', { name: 'Xong' }));
    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    expect(patch).not.toHaveBeenCalled();

    fireEvent.click(within(idea).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0][1].ideaDevelopmentAnalysis[0].issue).toBe('Nội dung mới.');
  });

  it('Trả bài is refused (no confirm, no POST) while a card holds changes on a reviewed essay', async () => {
    setupApi({}, 'reviewed');
    await openAdvanced();
    const coherence = openSection('coherence');
    fireEvent.click(within(coherence).getByRole('button', { name: 'Bỏ ý này' }));

    fireEvent.click(document.getElementById('btn-deliver') as HTMLElement);
    expect(screen.getByText(/còn thay đổi chưa đưa vào draft/)).toBeTruthy();
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(within(coherence).getByRole('button', { name: 'Hủy' }));
    fireEvent.click(document.getElementById('btn-deliver') as HTMLElement);
    expect(document.querySelector('dialog[open]')).not.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it('the leave-page guard fires while a card holds changes and clears after Hủy', async () => {
    setupApi();
    await openAdvanced();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    const coherence = openSection('coherence');
    fireEvent.click(within(coherence).getByRole('button', { name: 'Bỏ ý này' }));
    expect(leave()).toBe(true);
    fireEvent.click(within(coherence).getByRole('button', { name: 'Hủy' }));
    expect(leave()).toBe(false);
  });

  it('card edits carried into Sửa JSON stay guarded: no save, no Trả bài, no reopen, no leave until Lưu vào draft', async () => {
    setupApi({}, 'reviewed');
    await openAdvanced();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const idea = openSection('idea-development');
    fireEvent.click(within(idea).getAllByRole('button', { name: 'Sửa' })[0]);
    fireEvent.change(within(idea).getByLabelText('Vấn đề *'), { target: { value: 'Nội dung mới.' } });
    fireEvent.click(within(idea).getByRole('button', { name: 'Xong' }));
    fireEvent.click(within(idea).getAllByRole('button', { name: 'Bỏ ý này' })[1]);
    fireEvent.click(within(idea).getByRole('button', { name: 'Sửa JSON' }));
    const textarea = () => within(document.getElementById('edit-idea-development') as HTMLElement)
      .getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement;
    expect(textarea().value).toContain('Nội dung mới.');
    expect(textarea().value).not.toContain('Cities are crowded.');

    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    fireEvent.click(document.getElementById('btn-deliver') as HTMLElement);
    expect(screen.getByText(/còn thay đổi chưa đưa vào draft/)).toBeTruthy();
    expect(patch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(leave()).toBe(true);

    openSection('idea-development');
    openSection('coherence');
    expect(document.getElementById('edit-coherence')).toBeNull();
    expect(textarea().value).toContain('Nội dung mới.');

    fireEvent.click(within(document.getElementById('edit-idea-development') as HTMLElement).getByRole('button', { name: 'Lưu vào draft' }));
    expect(leave()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0][1].ideaDevelopmentAnalysis).toEqual([{ ...IDEA[0], issue: 'Nội dung mới.' }]);
  });

  it('Sửa JSON with no card change is not pending and lets another section open', async () => {
    setupApi();
    await openAdvanced();
    const coherence = openSection('coherence');
    fireEvent.click(within(coherence).getByRole('button', { name: 'Sửa JSON' }));
    const idea = openSection('idea-development');
    expect(within(idea).getByText('Đang giữ 2/2 ý')).toBeTruthy();
  });

  it('saves [] when every coherence card is dropped', async () => {
    setupApi();
    await openAdvanced();
    const coherence = openSection('coherence');
    fireEvent.click(within(coherence).getByRole('button', { name: 'Bỏ ý này' }));
    fireEvent.click(within(coherence).getByRole('button', { name: 'Lưu vào draft' }));
    fireEvent.click(screen.getByRole('button', { name: '💾 Lưu & duyệt *' }));
    expect(patch.mock.calls[0][1].coherenceAnalysis).toEqual([]);
  });

  it('string suggestion opens the JSON textarea and a null section stays JSON-only', async () => {
    setupApi({
      coherenceAnalysis: [{ location: '', issue: 'x', explanation: 'y', suggestion: 'Dùng however' }],
      ideaDevelopmentAnalysis: null,
    });
    await openAdvanced();

    const coherenceSection = document.getElementById('section-coherence') as HTMLElement;
    expect(within(coherenceSection).getByRole('button', { name: '✏ Sửa JSON' })).toBeTruthy();
    const coherence = openSection('coherence');
    expect(within(coherence).queryByRole('button', { name: 'Bỏ ý này' })).toBeNull();
    expect((within(coherence).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement).value).toContain('Dùng however');
    fireEvent.click(within(coherence).getByRole('button', { name: 'Hủy' }));

    const idea = openSection('idea-development');
    expect(within(idea).queryByRole('button', { name: 'Bỏ ý này' })).toBeNull();
    expect((within(idea).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement).value).toBe('');
  });
});
