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

    // Standard deliver succeeds after canonical reload clears staleConflict
    fireEvent.click(screen.getByRole('button', { name: '✓ Trả bài cho học viên' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Trả bài' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toBe('/admin/writing/essays/essay-stale-1/mark-delivered');
    await screen.findByText('Đã trả bài cho học viên.');
  });

  it('blocks instructor deliver on a clean claimed instructor review after 409 stale_version until reloaded', async () => {
    const staleErr = Object.assign(new Error('Bài viết đã có bản nhận xét mới hơn ở tab khác.'), {
      status: 409,
      detail: {
        error_code: 'stale_version',
        message: 'Bài viết đã có bản nhận xét mới hơn ở tab khác.',
        current_version: 2,
      },
    });
    const instructorDetail = (version: number, summary: string) => ({
      ...sampleDetail(version, summary, 'reviewed'),
      grading_tier: 'instructor',
    });
    const claimedQueue = [{
      review: {
        id: 'rev-claimed-1',
        status: 'claimed',
        claimed_by: 'admin-1',
        claimed_by_email: 'teacher@averlearning.test',
      },
    }];

    let essayGetCount = 0;
    get = vi.fn().mockImplementation(async (path: string) => {
      if (path.startsWith('/admin/instructor/queue')) return claimedQueue;
      essayGetCount += 1;
      return essayGetCount === 1
        ? instructorDetail(1, 'Instructor v1')
        : instructorDetail(2, 'Instructor v2 reloaded');
    });
    patch = vi.fn().mockRejectedValueOnce(staleErr);
    post = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Instructor v1');

    // Clean save on instructor review hits 409 stale_version -> sets staleConflict while dirty remains false
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Bài viết đã có bản nhận xét mới hơn ở tab khác.')).toBeTruthy();

    // Clicking Instructor Panel's deliver button MUST NOT open ConfirmDialog or POST /deliver
    const panel = document.getElementById('instructor-panel') as HTMLElement;
    fireEvent.click(within(panel).getByRole('button', { name: '✓ Trả bài cho học viên' }));
    expect(screen.getByText('Bài viết đã có bản nhận xét mới hơn. Vui lòng tải lại bài trước khi trả bài.')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();

    // Reloading clears staleConflict and allows instructor deliver to proceed
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    await screen.findByText('Instructor v2 reloaded');
    expect(screen.queryByRole('button', { name: 'Tải lại bài' })).toBeNull();

    fireEvent.click(within(document.getElementById('instructor-panel') as HTMLElement).getByRole('button', { name: '✓ Trả bài cho học viên' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Trả bài cho học viên' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toBe('/admin/instructor/reviews/rev-claimed-1/deliver');
  });

  it('confirms before discarding uncommitted open-editor edits, disables fieldset during pending reload GET, and restores editing if GET fails', async () => {
    const staleErr = Object.assign(new Error('Bài viết đã có bản nhận xét mới hơn ở tab khác.'), {
      status: 409,
      detail: {
        error_code: 'stale_version',
        message: 'Bài viết đã có bản nhận xét mới hơn ở tab khác.',
        current_version: 2,
      },
    });
    let resolveReload1!: (val: unknown) => void;
    let rejectReload1!: (err: unknown) => void;
    let resolveReload2!: (val: unknown) => void;
    let reloadAttempt = 0;

    get = vi.fn().mockImplementation((path: string) => {
      if (path !== '/admin/writing/essays/essay-stale-1') return Promise.resolve({});
      reloadAttempt += 1;
      if (reloadAttempt === 1) return Promise.resolve(sampleDetail(1, 'Initial v1', 'reviewed'));
      if (reloadAttempt === 2) {
        return new Promise((resolve, reject) => {
          resolveReload1 = resolve;
          rejectReload1 = reject;
        });
      }
      return new Promise((resolve) => {
        resolveReload2 = resolve;
      });
    });
    patch = vi.fn().mockRejectedValueOnce(staleErr);
    post = vi.fn();
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Initial v1');

    // Trigger 409 stale_version while clean (dirty === false)
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));

    // Open overview section editor and type an uncommitted edit WITHOUT clicking "Lưu vào draft"
    const section = document.querySelector('[data-section="overview"]') as HTMLElement;
    fireEvent.click(within(section).getByRole('button', { name: /Sửa/ }));
    const editor = within(section).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: 'Uncommitted open editor text' } });

    // Clicking "Tải lại bài" MUST prompt confirmation even though dirty === false
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    const confirmDialog1 = await screen.findByRole('alertdialog');
    expect(confirmDialog1.textContent).toContain('Tải lại bản nhận xét mới nhất?');

    // Cancelling preserves the open editor and uncommitted text
    fireEvent.click(within(confirmDialog1).getByRole('button', { name: 'Huỷ' }));
    expect((within(section).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Uncommitted open editor text');
    expect(reloadAttempt).toBe(1);

    // Confirming starts deferred GET: fieldset + reload button are disabled while GET is pending
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Tải lại bài' }));
    await waitFor(() => expect(reloadAttempt).toBe(2));

    const fieldset = document.querySelector('fieldset.grade-fieldset') as HTMLFieldSetElement;
    expect(fieldset.disabled).toBe(true);
    expect((document.getElementById('btn-reload-stale') as HTMLButtonElement).disabled).toBe(true);
    expect(typeof resolveReload1).toBe('function');

    // Failing the deferred GET re-enables fieldset + reload button and preserves open editor text
    rejectReload1(new Error('Gateway timeout'));
    await screen.findByText('Không tải lại được bài: Gateway timeout');
    expect(fieldset.disabled).toBe(false);
    expect((document.getElementById('btn-reload-stale') as HTMLButtonElement).disabled).toBe(false);
    expect((within(section).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Uncommitted open editor text');

    // Second reload attempt locks fieldset until GET resolves, then renders latest v2 and re-enables editing
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Tải lại bài' }));
    await waitFor(() => expect(reloadAttempt).toBe(3));
    expect(fieldset.disabled).toBe(true);
    expect((document.getElementById('btn-reload-stale') as HTMLButtonElement).disabled).toBe(true);

    resolveReload2(sampleDetail(2, 'Fresh v2 after reload', 'reviewed'));
    await screen.findByText('Fresh v2 after reload');
    expect(fieldset.disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Tải lại bài' })).toBeNull();
  });

  it('resets RatingPanel to canonical v2/v3 rating, note, and status after 409 stale_version reload (PR #3302 Codex P2)', async () => {
    const staleErr = (currentVersion: number) => Object.assign(
      new Error('Bài viết đã có bản nhận xét mới hơn ở tab khác.'),
      {
        status: 409,
        detail: {
          error_code: 'stale_version',
          message: 'Bài viết đã có bản nhận xét mới hơn ở tab khác.',
          current_version: currentVersion,
        },
      },
    );
    const v1 = sampleDetail(1, 'Version 1 graded', 'graded');
    const v2Cleared = sampleDetail(2, 'Version 2 regraded (unrated)', 'graded');
    const v3Rated = {
      ...sampleDetail(3, 'Version 3 regraded (rated)', 'graded'),
      grade_rating: {
        rating: 5,
        note: 'Canonical v3 note',
        rated_at: '2026-12-15T10:00:00Z',
      },
    };

    get = vi.fn()
      .mockResolvedValueOnce(v1)
      .mockResolvedValueOnce(v2Cleared)
      .mockResolvedValueOnce(v3Rated);
    patch = vi.fn()
      .mockRejectedValueOnce(staleErr(2))
      .mockRejectedValueOnce(staleErr(3));
    post = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Version 1 graded');

    // Rate v1 -> save rating -> status becomes saved
    fireEvent.click(screen.getByRole('button', { name: '3 sao' }));
    const noteInput = document.getElementById('gr-note') as HTMLTextAreaElement;
    fireEvent.change(noteInput, { target: { value: 'Old v1 note' } });
    fireEvent.click(document.getElementById('gr-save') as HTMLButtonElement);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]).toEqual([
      '/admin/writing/essays/essay-stale-1/grade-rating',
      { rating: 3, note: 'Old v1 note' },
    ]);
    expect(document.getElementById('gr-status')?.textContent).toBe('✓ Đã lưu đánh giá');

    // Hit 409 stale_version on save -> reload v2 (no grade_rating) -> RatingPanel resets cleanly
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    await screen.findByText('Version 2 regraded (unrated)');

    for (let star = 1; star <= 5; star += 1) {
      expect(screen.getByRole('button', { name: `${star} sao` }).getAttribute('aria-pressed')).toBe('false');
    }
    expect((document.getElementById('gr-note') as HTMLTextAreaElement).value).toBe('');
    expect(document.getElementById('gr-status')?.textContent).toBe('');

    // Clicking save rating on cleared v2 validates 0 stars instead of submitting stale v1 rating
    fireEvent.click(document.getElementById('gr-save') as HTMLButtonElement);
    expect(document.getElementById('gr-status')?.textContent).toBe('Chọn 1–5 sao trước khi lưu.');
    expect(post).toHaveBeenCalledTimes(1);

    // Hit 409 again -> reload v3 (with canonical rating 5 + note) -> RatingPanel reflects canonical v3
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài' }));
    await screen.findByText('Version 3 regraded (rated)');

    expect(screen.getByRole('button', { name: '5 sao' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '3 sao' }).getAttribute('aria-pressed')).toBe('false');
    expect((document.getElementById('gr-note') as HTMLTextAreaElement).value).toBe('Canonical v3 note');
    expect(document.getElementById('gr-status')?.textContent).toMatch(/^Đã đánh giá /);
  });

  it('sends base_revision on composed versions, updates base_revision across consecutive saves, and preserves dirty edits on 409 stale_version (D-266 / #242)', async () => {
    const rev0 = '2026-12-18T03:10:15.123456+00:00';
    const rev1 = '2026-12-18T03:12:30.654321+00:00';
    const rev2 = '2026-12-18T03:14:45.999999+00:00';

    const initialComposed = {
      ...sampleDetail(2, 'Composed rev0', 'reviewed'),
      current_revision: rev0,
    };
    const afterSave1CanonicalNoTopRev = sampleDetail(2, 'Composed rev1', 'reviewed');
    const afterSave2Canonical = {
      ...sampleDetail(2, 'Composed rev2', 'reviewed'),
      current_revision: rev2,
    };

    get = vi.fn()
      .mockResolvedValueOnce(initialComposed)
      .mockResolvedValueOnce(afterSave1CanonicalNoTopRev)
      .mockResolvedValueOnce(afterSave2Canonical);
    patch = vi.fn()
      .mockResolvedValueOnce({
        essay_id: 'essay-stale-1',
        status: 'reviewed',
        is_manually_edited: true,
        current_version: 2,
        current_revision: rev1,
      })
      .mockResolvedValueOnce({
        essay_id: 'essay-stale-1',
        status: 'reviewed',
        is_manually_edited: true,
        current_version: 2,
        current_revision: rev2,
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('Stale composed revision'), {
          status: 409,
          detail: {
            error_code: 'stale_version',
            message: 'Bài viết đã có bản nhận xét mới hơn ở tab hoặc phiên khác. Vui lòng tải lại bài trước khi lưu.',
            current_version: 2,
          },
        }),
      );
    post = vi.fn();
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Composed rev0');

    // Save 1: sends base_version=2 & base_revision=rev0
    makeEdit('Edited from rev0');
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][0]).toBe(
      `/admin/writing/essays/essay-stale-1/feedback?base_version=2&base_revision=${encodeURIComponent(rev0)}`,
    );

    // Save 2 (same tab consecutive save): uses updated rev1 (via PATCH current_revision fallback)
    await screen.findByText('Composed rev1');
    makeEdit('Edited from rev1');
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1][0]).toBe(
      `/admin/writing/essays/essay-stale-1/feedback?base_version=2&base_revision=${encodeURIComponent(rev1)}`,
    );

    // Save 3: sends canonical rev2; when another tab won the race (409 stale_version), keeps dirty draft & shows Tải lại bài
    await screen.findByText('Composed rev2');
    makeEdit('Unsaved edit on rev2');
    fireEvent.click(screen.getByRole('button', { name: /Lưu & duyệt/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(3));
    expect(patch.mock.calls[2][0]).toBe(
      `/admin/writing/essays/essay-stale-1/feedback?base_version=2&base_revision=${encodeURIComponent(rev2)}`,
    );
    expect(await screen.findByRole('button', { name: 'Tải lại bài' })).toBeTruthy();
    expect(screen.getByText('Unsaved edit on rev2')).toBeTruthy();
  });
});
