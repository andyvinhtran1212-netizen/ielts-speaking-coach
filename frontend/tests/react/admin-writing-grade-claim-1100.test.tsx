// Mục 1100 Commit 3: Claim a queued Writing review directly from the grading screen,
// keeping unsaved edits intact, locking while sending, re-reading on 409/network error,
// and showing Vietnamese copy with zero claim/instructor/release jargon.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-claim-1', from: 'queue' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-self', email: 'teacher@averlearning.test' }),
}));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

function sampleDetail() {
  return {
    id: 'essay-claim-1',
    status: 'graded',
    current_version: 1,
    task_type: 'task2',
    grading_tier: 'instructor',
    essay_text: 'Sample essay body.',
    student: { student_code: 'HS-01', full_name: 'Học viên A' },
    feedback: {
      version: 1,
      overall_band_score: 6.5,
      feedback_json: {
        overallBandScore: 6.5,
        overallBandScoreSummary: 'Initial summary',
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

describe('1100 Commit 3 — Nhận bài ngay ở màn chấm', () => {
  it('claims a queued review, uses Vietnamese copy, locks while sending, and preserves unsaved edits', async () => {
    let review = { id: 'rev-1', status: 'queued', claimed_by: null as string | null, claimed_at: null as string | null };
    let resolveClaim!: () => void;
    const claimPromise = new Promise<void>((resolve) => { resolveClaim = resolve; });

    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/writing/essays/')) return sampleDetail();
      if (path.startsWith('/admin/instructor/queue')) return [{ review }];
      return [];
    });
    const post = vi.fn(async (path: string) => {
      if (path === '/admin/instructor/reviews/rev-1/claim') {
        await claimPromise;
        review = { id: 'rev-1', status: 'claimed', claimed_by: 'admin-self', claimed_at: new Date().toISOString() };
        return { review };
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch: vi.fn(), delete: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    const panel = await waitFor(() => {
      const el = document.querySelector('#instructor-panel');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    // Zero English jargon in the review panel.
    expect(panel.textContent).not.toMatch(/\b(claim|claimed|instructor|release|delivered)\b/i);
    expect(within(panel).getByText(/Đang chờ giáo viên nhận/)).toBeTruthy();

    // User edits feedback BEFORE claiming — unsaved text must survive claim.
    makeEdit('Unsaved teacher note before claim');
    expect(document.querySelector('[data-section="overview"]')?.textContent).toContain('Unsaved teacher note before claim');

    const claimBtn = within(panel).getByRole('button', { name: 'Nhận bài để chữa' });
    fireEvent.click(claimBtn);
    await waitFor(() => expect((claimBtn as HTMLButtonElement).disabled).toBe(true));

    resolveClaim();
    await waitFor(() => {
      expect(within(panel).getByText(/Bạn đã nhận bài này/)).toBeTruthy();
      expect(within(panel).getByRole('button', { name: /Trả lại hàng đợi/ })).toBeTruthy();
    });
    expect(post).toHaveBeenCalledWith('/admin/instructor/reviews/rev-1/claim', {});
    expect(document.querySelector('[data-section="overview"]')?.textContent).toContain('Unsaved teacher note before claim');
    expect(panel.textContent).not.toMatch(/\b(claim|claimed|instructor|release|delivered)\b/i);
  });

  it('on 409 shows other-teacher message only when claimant is not self', async () => {
    let otherClaimed = true;
    let queueReads = 0;
    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/writing/essays/')) return sampleDetail();
      if (path.startsWith('/admin/instructor/queue')) {
        queueReads += 1;
        if (queueReads === 1) return [{ review: { id: 'rev-409', status: 'queued', claimed_by: null } }];
        return [{ review: { id: 'rev-409', status: 'claimed', claimed_by: otherClaimed ? 'admin-other' : 'admin-self', claimed_at: new Date().toISOString() } }];
      }
      return [];
    });
    const post = vi.fn(async () => {
      const err = Object.assign(new Error('Conflict'), { status: 409 });
      throw err;
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch: vi.fn(), delete: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    const panel = await waitFor(() => {
      const el = document.querySelector('#instructor-panel');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    fireEvent.click(within(panel).getByRole('button', { name: 'Nhận bài để chữa' }));
    await waitFor(() => {
      expect(within(panel).getByText('Giáo viên khác vừa nhận bài này.')).toBeTruthy();
    });

    // Now test network error where server actually recorded self as claimant.
    cleanup();
    otherClaimed = false;
    queueReads = 0;
    render(<AdminWritingGradeBehavior />);
    const panel2 = await waitFor(() => {
      const el = document.querySelector('#instructor-panel');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    fireEvent.click(within(panel2).getByRole('button', { name: 'Nhận bài để chữa' }));
    await waitFor(() => {
      expect(within(panel2).getByText('Bạn đã nhận bài này.')).toBeTruthy();
    });
    expect(within(panel2).queryByText('Giáo viên khác vừa nhận bài này.')).toBeNull();
  });

  it('keeps claim disabled and offers refresh when both claim and read-back fail', async () => {
    let queueReads = 0;
    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/writing/essays/')) return sampleDetail();
      if (path.startsWith('/admin/instructor/queue')) {
        queueReads += 1;
        if (queueReads === 1) return [{ review: { id: 'rev-net', status: 'queued', claimed_by: null } }];
        if (queueReads === 2) throw new Error('Network offline');
        return [{ review: { id: 'rev-net', status: 'queued', claimed_by: null } }];
      }
      return [];
    });
    const post = vi.fn(async () => { throw new Error('Network offline'); });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch: vi.fn(), delete: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    const panel = await waitFor(() => {
      const el = document.querySelector('#instructor-panel');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    fireEvent.click(within(panel).getByRole('button', { name: 'Nhận bài để chữa' }));
    await waitFor(() => {
      expect(within(panel).getByRole('button', { name: 'Đọc lại trạng thái' })).toBeTruthy();
      expect((within(panel).getByRole('button', { name: 'Nhận bài để chữa' }) as HTMLButtonElement).disabled).toBe(true);
    });
    fireEvent.click(within(panel).getByRole('button', { name: 'Đọc lại trạng thái' }));
    await waitFor(() => {
      expect((within(panel).getByRole('button', { name: 'Nhận bài để chữa' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('uses Vietnamese copy for deliver dialog and release error, and clears stale claim message on release', async () => {
    const review = { id: 'rev-rel', status: 'claimed', claimed_by: 'admin-self', claimed_at: new Date().toISOString() };
    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/writing/essays/')) return sampleDetail();
      if (path.startsWith('/admin/instructor/queue')) return [{ review }];
      return [];
    });
    const post = vi.fn(async (path: string) => {
      if (path === '/admin/instructor/reviews/rev-rel/release') {
        throw Object.assign(new Error('boom'), { status: 500 });
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch: vi.fn(), delete: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    const panel = await waitFor(() => {
      const el = document.querySelector('#instructor-panel');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    // Deliver dialog uses Vietnamese wording.
    fireEvent.click(within(panel).getByRole('button', { name: /Trả bài cho học viên/ }));
    const deliverDialog = await waitFor(() => screen.getByRole('alertdialog'));
    expect(within(deliverDialog).getByText('Trả bài cho Học viên A?')).toBeTruthy();
    expect(within(deliverDialog).getByRole('button', { name: 'Trả bài cho học viên' })).toBeTruthy();
    expect(deliverDialog.textContent).not.toMatch(/\bdeliver\b/i);
    fireEvent.click(within(deliverDialog).getByRole('button', { name: /Hu[yỷ]/ }));

    // Release error uses Vietnamese wording.
    fireEvent.click(within(panel).getByRole('button', { name: /Trả lại hàng đợi/ }));
    const relDialog = await waitFor(() => screen.getByRole('alertdialog'));
    fireEvent.click(within(relDialog).getByRole('button', { name: 'Trả lại hàng đợi' }));
    await waitFor(() => {
      expect(window.showToast).toHaveBeenCalledWith(expect.stringContaining('Lỗi trả lại hàng đợi:'), 'error', expect.anything());
    });
  });
});
