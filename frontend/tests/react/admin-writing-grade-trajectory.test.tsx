import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-traj-1', from: 'queue' }));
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

const TRAJECTORY = {
  current_band: 6.5,
  average_last_5: 6.1,
  trend: 'improving',
  trend_explanation: 'Band tăng đều.',
  next_target: 'Lên 7.0.',
  criteria_breakdown: { TR: 7 },
  model_note: 'keep-me',
};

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
    bandTrajectoryAnalysis: TRAJECTORY,
    ...overrides,
  };
}

function setupApi(overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, status = 'graded') {
  const detail = {
    id: 'essay-traj-1',
    status,
    task_type: 'task2',
    grading_tier: 'standard',
    essay_text: 'Technology helps students. Cities are crowded.',
    student: { student_code: 'HS-01', full_name: 'Học viên A' },
    feedback: { overall_band_score: 6.5, feedback_json: sampleFeedback(overrides) },
    ...extra,
  };
  get = vi.fn().mockResolvedValue(detail);
  patch = vi.fn().mockResolvedValue({ essay_id: 'essay-traj-1', status: 'reviewed', is_manually_edited: true });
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
      SECTION_RENDERERS: {
        coherence: (v: unknown) => Array.isArray(v) ? `<div>coherence:${v.length}</div>` : '<div>coherence:none</div>',
        'idea-development': (v: unknown) => Array.isArray(v) ? `<div>idea:${v.length}</div>` : '<div>idea:none</div>',
        trajectory: (v: any) => `<div>traj:${v ? 'yes' : 'none'}</div>`,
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

async function openTrajectory() {
  render(<AdminWritingGradeBehavior />);
  await screen.findByText(/^traj:/);
  const section = document.getElementById('section-trajectory') as HTMLElement;
  fireEvent.click(within(section).getByRole('button', { name: /^✏ Sửa/ }));
  return document.getElementById('edit-trajectory') as HTMLElement;
}

function openSectionAgain() {
  const section = document.getElementById('section-trajectory') as HTMLElement;
  fireEvent.click(within(section).getByRole('button', { name: /^✏ Sửa/ }));
  return document.getElementById('edit-trajectory') as HTMLElement;
}

function savedTrajectory() {
  fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
  return patch.mock.calls[0][1].bandTrajectoryAnalysis;
}

const LOCK = 'Chữ này sẽ được viết lại theo band mới khi lưu.';

describe('WR-GRADE-TRAJECTORY-TEXT-1 Diễn biến band', () => {
  it('shows two text boxes and the numbers read-only; an edit sends only that text', async () => {
    setupApi();
    const traj = await openTrajectory();
    expect(within(traj).getByText(/Band bài này \(chỉ xem\)/)).toBeTruthy();
    expect(within(traj).queryByText(LOCK)).toBeNull();
    const next = within(traj).getByLabelText('Mục tiêu kế tiếp') as HTMLTextAreaElement;
    expect(next.disabled).toBe(false);
    fireEvent.change(next, { target: { value: 'Lên 7.0 trong 4 tuần.' } });
    fireEvent.click(within(traj).getByRole('button', { name: 'Lưu vào draft' }));
    expect(savedTrajectory()).toEqual({ ...TRAJECTORY, next_target: 'Lên 7.0 trong 4 tuần.' });
  });

  it('no edit saves the block unchanged', async () => {
    setupApi();
    const traj = await openTrajectory();
    fireEvent.click(within(traj).getByRole('button', { name: 'Lưu vào draft' }));
    expect(savedTrajectory()).toEqual(TRAJECTORY);
  });

  it('a criterion band change locks both boxes and keeps the loaded text', async () => {
    setupApi();
    const traj = await openTrajectory();
    fireEvent.change(within(traj).getByLabelText('Giải thích xu hướng'), { target: { value: 'Sửa tay.' } });
    fireEvent.change(screen.getByLabelText(/^Band Lexical/), { target: { value: '8' } });
    const edit = document.getElementById('edit-trajectory') as HTMLElement;
    expect(within(edit).getByText(LOCK)).toBeTruthy();
    const explain = within(edit).getByLabelText('Giải thích xu hướng') as HTMLTextAreaElement;
    expect(explain.disabled).toBe(true);
    expect(explain.value).toBe('Band tăng đều.');
    expect((within(edit).getByLabelText('Mục tiêu kế tiếp') as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(within(edit).getByRole('button', { name: 'Lưu vào draft' }));
    const saved = savedTrajectory();
    expect(saved.trend_explanation).toBe('Band tăng đều.');
    expect(saved.next_target).toBe('Lên 7.0.');
  });

  it('a locked form offers no Sửa JSON; a JSON draft opened before the lock cannot change the text', async () => {
    setupApi();
    const traj = await openTrajectory();
    fireEvent.click(within(traj).getByRole('button', { name: 'Sửa JSON' }));
    const edit = () => document.getElementById('edit-trajectory') as HTMLElement;
    const area = within(edit()).getByLabelText(/Sửa JSON:/) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: JSON.stringify({ ...TRAJECTORY, next_target: 'Sửa trong JSON.' }) } });
    fireEvent.change(screen.getByLabelText(/^Band Lexical/), { target: { value: '8' } });
    fireEvent.click(within(edit()).getByRole('button', { name: 'Lưu vào draft' }));
    expect(within(edit()).getByText(/Không đổi được trend_explanation \/ next_target/)).toBeTruthy();
    fireEvent.click(within(edit()).getByRole('button', { name: 'Hủy' }));

    const reopened = openSectionAgain();
    expect(within(reopened).queryByRole('button', { name: 'Sửa JSON' })).toBeNull();
    expect(within(reopened).getByText(LOCK)).toBeTruthy();
  });

  it('text saved to the draft before a band change is flagged, blocks Lưu & duyệt, and Bỏ phần sửa chữ restores the loaded text', async () => {
    setupApi();
    const traj = await openTrajectory();
    fireEvent.change(within(traj).getByLabelText('Mục tiêu kế tiếp'), { target: { value: 'Lên 7.5.' } });
    fireEvent.click(within(traj).getByRole('button', { name: 'Lưu vào draft' }));
    expect(screen.queryByRole('button', { name: 'Bỏ phần sửa chữ' })).toBeNull();

    fireEvent.change(screen.getByLabelText(/^Band Lexical/), { target: { value: '8' } });
    const section = document.getElementById('section-trajectory') as HTMLElement;
    expect(within(section).getAllByText(/phần sửa chữ ở Diễn biến band sẽ bị viết lại/).length).toBeGreaterThan(0);

    const reopened = openSectionAgain();
    expect((within(reopened).getByLabelText('Mục tiêu kế tiếp') as HTMLTextAreaElement).value).toBe('Lên 7.0.');
    fireEvent.click(within(reopened).getByRole('button', { name: 'Hủy' }));

    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    expect(patch).not.toHaveBeenCalled();

    fireEvent.click(within(section).getByRole('button', { name: 'Bỏ phần sửa chữ' }));
    expect(within(section).queryByRole('button', { name: 'Bỏ phần sửa chữ' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^💾 Lưu & duyệt/ }));
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0][1].bandTrajectoryAnalysis.next_target).toBe('Lên 7.0.');
    expect(patch.mock.calls[0][1].bandTrajectoryAnalysis.trend_explanation).toBe('Band tăng đều.');
  });

  it('locks at once when the loaded current_band already differs from the overall', async () => {
    setupApi({ bandTrajectoryAnalysis: { ...TRAJECTORY, current_band: 6 } });
    const traj = await openTrajectory();
    expect(within(traj).getByText(LOCK)).toBeTruthy();
    expect((within(traj).getByLabelText('Giải thích xu hướng') as HTMLTextAreaElement).disabled).toBe(true);
  });

  it('blind grading hides the block entirely', async () => {
    setupApi({}, { blind_grading_active: true });
    render(<AdminWritingGradeBehavior />);
    await screen.findByLabelText('Chế độ chấm mù bài thi thử');
    expect(document.getElementById('section-trajectory')).toBeNull();
    expect(screen.queryByText(/^traj:/)).toBeNull();
  });
});
