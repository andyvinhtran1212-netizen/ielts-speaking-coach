import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-stale-1', from: 'queue' }));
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

function sampleDetail(version: number, summary = `Summary v${version}`, status = 'graded') {
  return {
    id: 'essay-stale-1',
    status,
    current_version: version,
    task_type: 'task2',
    grading_tier: 'standard',
    essay_text: 'Sample essay body.',
    student: { student_code: 'HS-01', full_name: 'Học viên A' },
    feedback: {
      version,
      overall_band_score: 6.5,
      feedback_json: {
        overallBandScore: 6.5,
        overallBandScoreSummary: summary,
        keyTakeaways: { strengths: ['s'], areasForImprovement: ['a'] },
        criteriaFeedback: {
          mainCriterion: { title: 'Task Response', explanation: 'x', feedback: 'y', bandScore: 7 },
          coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'x', feedback: 'y', bandScore: 6 },
          lexicalResource: { title: 'Lexical Resource', explanation: 'x', feedback: 'y', bandScore: 6 },
          grammaticalRange: { title: 'Grammatical Range', explanation: 'x', feedback: 'y', bandScore: 6 },
        },
        mistakeAnalysis: [],
        aiContentAnalysis: { likelihood: 5, explanation: 'Natural' },
        improvedEssay: 'Improved.',
      },
    },
  };
}

function makeEdit(newSummary: string) {
  const section = document.querySelector('[data-section="overview"]')!;
  fireEvent.click(within(section as HTMLElement).getByRole('button', { name: /Sửa/ }));
  const editor = within(section as HTMLElement).getByRole('textbox');
  fireEvent.change(editor, { target: { value: newSummary } });
  fireEvent.click(within(section as HTMLElement).getByRole('button', { name: 'Lưu vào draft' }));
}

beforeEach(() => {
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    value: {
      SECTION_KEYS: {
        overview: 'overallBandScoreSummary',
        criteria: 'criteriaFeedback',
        mistakes: 'mistakeAnalysis',
        rewrites: 'sentenceRewrites',
        improved: 'improvedEssay',
      },
      SECTION_RENDERERS: {
        overview: (v: unknown) => `<div>${String(v ?? '')}</div>`,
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

describe('WRITING-SAVE-STALE-GUARD-1 (D-241)', () => {
  it('sends base_version from detail.current_version and updates version across consecutive saves (including PATCH current_version fallback)', async () => {
    const canonicalNoTopVersion = sampleDetail(2, 'Saved v2', 'reviewed');
    delete (canonicalNoTopVersion as Record<string, unknown>).current_version;
    delete (canonicalNoTopVersion.feedback as Record<string, unknown>).version;

    get = vi.fn()
      .mockResolvedValueOnce(sampleDetail(1, 'Initial v1', 'graded'))
      .mockResolvedValueOnce(canonicalNoTopVersion)
      .mockResolvedValueOnce(sampleDetail(2, 'Saved again v2', 'reviewed'));
    patch = vi.fn().mockResolvedValue({
      essay_id: 'essay-stale-1',
      status: 'reviewed',
      is_manually_edited: true,
      current_version: 2,
    });
    post = vi.fn();
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Initial v1');

    makeEdit('Edited once');
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][0]).toBe('/admin/writing/essays/essay-stale-1/feedback?base_version=1');

    await screen.findByText('Saved v2');
    makeEdit('Edited twice');
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1][0]).toBe('/admin/writing/essays/essay-stale-1/feedback?base_version=2');
  });

  it('keeps dirty edits on 409 stale_version, confirms before reload, preserves dirty if reload fails, and blocks deliver/saveNext', async () => {
    const staleErr = Object.assign(new Error('Bài viết đã có bản nhận xét mới hơn ở tab khác.'), {
      status: 409,
      detail: {
        error_code: 'stale_version',
        message: 'Bài viết đã có bản nhận xét mới hơn ở tab khác.',
        current_version: 2,
      },
    });
    get = vi.fn()
      .mockResolvedValueOnce(sampleDetail(1, 'Tab A v1', 'reviewed'))
      .mockRejectedValueOnce(new Error('Mất kết nối tạm thời'))
      .mockResolvedValueOnce(sampleDetail(2, 'Latest v2 from Tab B', 'reviewed'));
    patch = vi.fn().mockRejectedValue(staleErr);
    post = vi.fn().mockResolvedValue({});
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Tab A v1');

    makeEdit('Unsaved local edit');
    const hrefBefore = window.location.href;

    // Attempt save-and-next -> must abort cleanly without navigating or calling mark-delivered
    fireEvent.click(screen.getByRole('button', { name: /Lưu & về queue/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(window.location.href).toBe(hrefBefore);
    expect(screen.getByText('Bài viết đã có bản nhận xét mới hơn ở tab khác.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Lưu & duyệt \*/ })).toBeTruthy();
    expect(screen.getByText('Unsaved local edit')).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    // Clicking deliver while staleConflict (and dirty) after 409 stale_version MUST NOT call mark-delivered
    fireEvent.click(screen.getByRole('button', { name: '✓ Trả bài cho học viên' }));
    expect(screen.getByText('Bài viết đã có bản nhận xét mới hơn. Vui lòng tải lại bài trước khi trả bài.')).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    // Clicking Sao chép while dirty -> save-before confirms -> 409 stale_version aborts before /render
    fireEvent.click(screen.getByRole('button', { name: '📋 Sao chép' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Lưu & sao chép' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(get).toHaveBeenCalledTimes(1); // initial load only; /render NOT called

    // Clicking "Tải lại bài" asks confirmation before discarding edits
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Tải lại bản nhận xét mới nhất?');

    // Cancel keeps dirty edits intact
    fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ' }));
    expect(screen.getByText('Unsaved local edit')).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(1);

    // Confirm reload when GET fails -> keeps dirty edits + reload button
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Tải lại bài' }));
    await screen.findByText('Không tải lại được bài: Mất kết nối tạm thời');
    expect(screen.getByText('Unsaved local edit')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Lưu & duyệt \*/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tải lại bài' })).toBeTruthy();

    // Confirm reload when GET succeeds -> updates to v2, clears dirty and reload button
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Tải lại bài' }));
    await screen.findByText('Latest v2 from Tab B');
    expect(screen.queryByRole('button', { name: 'Tải lại bài' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Lưu & duyệt \*/ })).toBeNull();

    // Next save uses reloaded current_version=2
    patch.mockResolvedValueOnce({ essay_id: 'essay-stale-1', status: 'reviewed', is_manually_edited: true });
    get.mockResolvedValueOnce(sampleDetail(3, 'Saved v3', 'reviewed'));
    makeEdit('Fresh edit on v2');
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
    expect(patch.mock.calls[2][0]).toBe('/admin/writing/essays/essay-stale-1/feedback?base_version=2');
  });

  it('preserves existing behavior for wrong-status 409 and version-budget 409 without showing Tải lại bài', async () => {
    for (const msg of [
      "Cannot save edits on essay with status 'delivered'. Allowed states: graded, reviewed.",
      'Đã đạt tối đa 3 version cho bài này — không thể thêm bản chỉnh sửa.',
    ]) {
      cleanup();
      get = vi.fn().mockResolvedValue(sampleDetail(1, 'Initial', 'graded'));
      patch = vi.fn().mockRejectedValue(Object.assign(new Error(msg), { status: 409, detail: msg }));
      Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post: vi.fn() } });

      render(<AdminWritingGradeBehavior />);
      await screen.findByText('Initial');
      makeEdit('Edit attempt');
      fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));

      await screen.findByText(`Save failed: ${msg}`);
      expect(screen.queryByRole('button', { name: 'Tải lại bài' })).toBeNull();
    }
  });

  it('blocks direct deliver on a clean reviewed essay after 409 stale_version until reloaded', async () => {
    const staleErr = Object.assign(new Error('Bài viết đã có bản nhận xét mới hơn ở tab khác.'), {
      status: 409,
      detail: {
        error_code: 'stale_version',
        message: 'Bài viết đã có bản nhận xét mới hơn ở tab khác.',
        current_version: 2,
      },
    });
    get = vi.fn()
      .mockResolvedValueOnce(sampleDetail(1, 'Clean reviewed v1', 'reviewed'))
      .mockResolvedValueOnce(sampleDetail(2, 'Reloaded reviewed v2', 'reviewed'));
    patch = vi.fn().mockRejectedValueOnce(staleErr);
    post = vi.fn().mockResolvedValue({ status: 'delivered' });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Clean reviewed v1');

    // Save without editing (dirty === false, status === 'reviewed') -> hits 409 stale_version
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Bài viết đã có bản nhận xét mới hơn ở tab khác.')).toBeTruthy();

    // Clicking "Trả bài cho học viên" while staleConflict is set MUST NOT open deliver confirm or call mark-delivered
    fireEvent.click(screen.getByRole('button', { name: '✓ Trả bài cho học viên' }));
    expect(screen.getByText('Bài viết đã có bản nhận xét mới hơn. Vui lòng tải lại bài trước khi trả bài.')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();

    // Clean stale reload clears staleConflict without confirm dialog (dirty === false)
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    await screen.findByText('Reloaded reviewed v2');
    expect(screen.queryByRole('button', { name: 'Tải lại bài' })).toBeNull();
  });
});
