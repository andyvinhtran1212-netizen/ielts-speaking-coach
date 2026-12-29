// Mục 677 · D-799: /admin/writing/grade on the v2 admin design tokens.
// UI-only change: block order, keyboard shortcuts, drafts, leave warning and
// every write contract (method, path, body) must stay identical.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ params: new URLSearchParams({ id: 'essay-1' }) }));
const guardSpy = vi.hoisted(() => ({ fn: null as null | ((event: Event) => unknown) }));

vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test', role: 'admin' }),
}));
vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({ children, pageStylesheets, tailwindLayer }: {
    children: React.ReactNode;
    pageStylesheets: (string | { href: string })[];
    tailwindLayer?: boolean;
  }) => (
    <div
      data-testid="shell"
      data-tailwind={String(tailwindLayer)}
      data-sheets={pageStylesheets.map((s) => (typeof s === 'string' ? s : s.href)).join(' ')}
    >
      {children}
    </div>
  ),
}));
vi.mock('@/lib/navigation-guard', () => ({
  registerNavigationGuard: (fn: (event: Event) => unknown) => {
    guardSpy.fn = fn;
    return () => { if (guardSpy.fn === fn) guardSpy.fn = null; };
  },
}));

import AdminWritingGradeLayout from '@/app/(authed-admin-writing-grade)/layout';
import {
  AdminWritingGradeBehavior,
  AdminWritingGradeLoading,
} from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

function essay(over: Record<string, unknown> = {}) {
  return {
    id: 'essay-1',
    status: 'graded',
    task_type: 'task2',
    grading_tier: 'standard',
    analysis_level: 3,
    current_version: 2,
    essay_text: 'Synthetic essay body for v2 contract verification.',
    prompt_text: 'Some people prefer studying online.',
    selected_model: 'gemini-2.5-pro',
    student: { id: 'stu-1', student_code: 'HV-01', full_name: 'Fixture Student' },
    regrade_count: 1,
    is_manually_edited: false,
    instructor_note: 'Initial note',
    feedback: {
      version: 2,
      overall_band_score: 6.5,
      model_used: 'claude-sonnet-5-5',
      feedback_json: {
        overallBandScore: 6.5,
        overallBandScoreSummary: 'Bài viết đạt band 6.5.',
        criteriaFeedback: {
          mainCriterion: { bandScore: 6.5, feedback: 'Good TR.' },
          coherenceCohesion: { bandScore: 6.5, feedback: 'Good CC.' },
          lexicalResource: { bandScore: 6.5, feedback: 'Good LR.' },
          grammaticalRange: { bandScore: 6.5, feedback: 'Good GRA.' },
        },
        mistakes: [],
      },
    },
    ...over,
  };
}

function mockApi(overrides: Record<string, unknown> = {}) {
  const api = {
    get: vi.fn(async (path: string) => {
      if (path.startsWith('/admin/instructor/queue?')) return { reviews: [] };
      if (path.startsWith('/admin/writing/essays/essay-1')) return essay();
      return {};
    }),
    post: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    ...overrides,
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  return api;
}

beforeEach(() => {
  nav.params = new URLSearchParams({ id: 'essay-1' });
  guardSpy.fn = null;
  const dialog = HTMLDialogElement.prototype;
  dialog.showModal = function showModal() { this.setAttribute('open', ''); };
  dialog.close = function close() { this.removeAttribute('open'); };
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
});

describe('/admin/writing/grade v2 (mục 677 · D-799)', () => {
  it('provides v2 fonts, drops legacy writing stylesheets and keeps admin-surface + lightbox', () => {
    render(<AdminWritingGradeLayout><p>nội dung</p></AdminWritingGradeLayout>);
    expect(screen.getByText('nội dung').closest('.av2-font-test')).toBeTruthy();
    const shell = screen.getByTestId('shell');
    expect(shell.dataset.tailwind).toBe('false');
    const sheets = shell.dataset.sheets?.split(' ') ?? [];
    expect(sheets).toContain('/css/aver-design/admin-surface.css');
    expect(sheets).toContain('/css/image-lightbox.css');
    expect(sheets).not.toContain('/css/admin-writing.css');
    expect(sheets).not.toContain('/css/admin-writing-grade.css');
  });

  it('wraps loading, error and ready states in av2-root with frameV2 on and off', async () => {
    render(<AdminWritingGradeLoading />);
    expect(screen.getByRole('status').classList.contains('av2-root')).toBe(true);
    cleanup();

    mockApi({ get: vi.fn().mockRejectedValue(new Error('máy chủ bận')) });
    render(<AdminWritingGradeBehavior frameV2={false} />);
    const alert = await screen.findByRole('alert');
    expect(alert.classList.contains('av2-root')).toBe(true);
    expect(alert.textContent).toContain('máy chủ bận');
    cleanup();

    mockApi();
    render(<AdminWritingGradeBehavior frameV2={true} />);
    await screen.findByRole('heading', { level: 1, name: /HV-01 — Fixture Student/ });
    expect(document.getElementById('state-ready')?.classList.contains('av2-root')).toBe(true);
  });

  it('preserves exact block order, four tabs and tab keyboard shortcuts', async () => {
    mockApi({
      get: vi.fn(async (path: string) => {
        if (path.startsWith('/admin/instructor/queue?')) {
          return [{ review: { id: 'rev-1', essay_id: 'essay-1', status: 'claimed', claimed_by: 'admin-1', claimed_at: '2026-12-24T00:00:00Z' } }];
        }
        return essay({ grading_tier: 'instructor' });
      }),
    });
    render(<AdminWritingGradeBehavior frameV2={true} />);
    await screen.findByRole('heading', { level: 1, name: /HV-01 — Fixture Student/ });

    // Top-level section order.
    const order = ['grade-rating-panel', 'instructor-panel', 'section-essay']
      .map((id) => document.getElementById(id));
    expect(order.every(Boolean)).toBe(true);
    expect(order[0]!.compareDocumentPosition(order[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(order[1]!.compareDocumentPosition(order[2]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Tab order + keyboard navigation (ArrowRight, End, Home, ArrowLeft).
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.id)).toEqual(['tab-tongquan', 'tab-loi', 'tab-nangcao', 'tab-baimau']);
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' });
    await waitFor(() => expect(tabs[1]!.getAttribute('aria-selected')).toBe('true'));
    fireEvent.keyDown(tabs[1]!, { key: 'End' });
    await waitFor(() => expect(tabs[3]!.getAttribute('aria-selected')).toBe('true'));
    fireEvent.keyDown(tabs[3]!, { key: 'Home' });
    await waitFor(() => expect(tabs[0]!.getAttribute('aria-selected')).toBe('true'));
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowLeft' });
    await waitFor(() => expect(tabs[3]!.getAttribute('aria-selected')).toBe('true'));
  });

  it('keeps RegradeModal v2-scoped with Escape close and Tab focus trap', async () => {
    mockApi();
    render(<AdminWritingGradeBehavior frameV2={true} />);
    fireEvent.click(await screen.findByRole('button', { name: '🔄 Chấm lại' }));
    const dialog = screen.getByRole('dialog', { name: 'Chấm lại bằng AI' });
    expect(dialog.closest('.av2-root')).toBeTruthy();

    const select = screen.getByLabelText('Cấp độ phân tích AI');
    const confirmBtn = within(dialog).getByRole('button', { name: 'Chấm lại' });
    confirmBtn.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(select);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('guards unsaved drafts via navigation guard until saved', async () => {
    const api = mockApi({
      patch: vi.fn(async () => ({ essay_id: 'essay-1', status: 'reviewed', current_version: 3, is_manually_edited: true })),
    });
    render(<AdminWritingGradeBehavior frameV2={true} />);
    await screen.findByRole('heading', { level: 1 });

    // Edit overview -> becomes dirty.
    const overviewSection = document.getElementById('section-overview')!;
    fireEvent.click(within(overviewSection).getByRole('button', { name: /Sửa/ }));
    fireEvent.change(within(overviewSection).getByRole('textbox'), { target: { value: 'Edited summary.' } });
    fireEvent.click(within(overviewSection).getByRole('button', { name: 'Lưu vào draft' }));

    await waitFor(() => expect(document.getElementById('btn-save')?.className).toContain('btn-dirty'));
    expect(typeof guardSpy.fn).toBe('function');
    const unloadEvent = new Event('beforeunload', { cancelable: true });
    guardSpy.fn!(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);

    fireEvent.click(document.getElementById('btn-save')!);
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch).toHaveBeenCalledWith(
      '/admin/writing/essays/essay-1/feedback?base_version=2',
      expect.objectContaining({ overallBandScoreSummary: 'Edited summary.' }),
    );
  });

  it('preserves exact write methods, paths and bodies across feedback, note, rating, deliver, revoke and regrade', async () => {
    let currentStatus = 'reviewed';
    const api = mockApi({
      get: vi.fn(async () => essay({ status: currentStatus, current_version: 2 })),
      patch: vi.fn(async (path: string) => {
        if (path.endsWith('/feedback')) return { essay_id: 'essay-1', status: currentStatus, current_version: 2, is_manually_edited: true };
        return { ok: true };
      }),
      post: vi.fn(async (path: string) => {
        if (path.endsWith('/mark-delivered')) { currentStatus = 'delivered'; return { essay_id: 'essay-1', status: 'delivered' }; }
        if (path.endsWith('/revoke-delivery')) { currentStatus = 'reviewed'; return { essay_id: 'essay-1', status: 'reviewed' }; }
        if (path.endsWith('/regrade')) return { essay_id: 'essay-1', status: 'grading', regrade_count: 2, analysis_level: 4 };
        if (path.endsWith('/grade-rating')) return { ok: true };
        return { ok: true };
      }),
    });

    render(<AdminWritingGradeBehavior frameV2={true} />);
    await screen.findByRole('heading', { level: 1 });

    // Rating
    fireEvent.click(screen.getByRole('button', { name: '4 sao' }));
    fireEvent.change(document.getElementById('gr-note')!, { target: { value: 'Rõ ràng' } });
    fireEvent.click(document.getElementById('gr-save')!);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/admin/writing/essays/essay-1/grade-rating',
      { rating: 4, note: 'Rõ ràng' },
    ));

    // Instructor note (on tab baimau)
    fireEvent.click(screen.getByRole('tab', { name: /Bài mẫu/i }));
    const noteSection = document.getElementById('section-instructor-note')!;
    fireEvent.click(within(noteSection).getByRole('button', { name: /Sửa/ }));
    fireEvent.change(within(noteSection).getByLabelText('Sửa: Note giảng viên'), { target: { value: 'Ghi chú mới' } });
    fireEvent.click(within(noteSection).getByRole('button', { name: 'Lưu note' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(
      '/admin/writing/essays/essay-1/instructor-note',
      { instructor_note: 'Ghi chú mới' },
    ));

    // Deliver -> Revoke
    fireEvent.click(document.getElementById('btn-deliver')!);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Trả bài' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/admin/writing/essays/essay-1/mark-delivered',
      { method: 'google_docs_paste', hide_subbands: false },
    ));

    await waitFor(() => expect(document.getElementById('btn-revoke')).toBeTruthy());
    fireEvent.click(document.getElementById('btn-revoke')!);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Thu hồi bài' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/admin/writing/essays/essay-1/revoke-delivery',
      {},
    ));

    // Regrade (last because accepted regrade reloads the essay).
    await waitFor(() => expect(document.getElementById('btn-regrade')).toBeTruthy());
    fireEvent.click(document.getElementById('btn-regrade')!);
    const regradeDialog = screen.getByRole('dialog', { name: 'Chấm lại bằng AI' });
    fireEvent.change(within(regradeDialog).getByLabelText('Cấp độ phân tích AI'), { target: { value: '4' } });
    fireEvent.click(within(regradeDialog).getByRole('button', { name: 'Chấm lại' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/admin/writing/essays/essay-1/regrade',
      { analysis_level: 4 },
    ));
  });

  it('preserves instructor deliver and release write contracts', async () => {
    const api = mockApi({
      get: vi.fn(async (path: string) => {
        if (path.startsWith('/admin/instructor/queue?')) {
          return [{ review: { id: 'rev-1', essay_id: 'essay-1', status: 'claimed', claimed_by: 'admin-1', claimed_at: '2026-12-24T00:00:00Z' } }];
        }
        return essay({ grading_tier: 'instructor', status: 'reviewed', current_version: 2 });
      }),
      post: vi.fn(async () => ({ ok: true })),
    });

    render(<AdminWritingGradeBehavior frameV2={true} />);
    await screen.findByRole('heading', { level: 1 });

    fireEvent.change(document.getElementById('instructor-note-input')!, { target: { value: 'Cố lên' } });
    const instPanel = document.getElementById('instructor-panel')!;
    const loads = () => api.get.mock.calls.filter(([path]) => String(path).startsWith('/admin/instructor/queue?')).length;
    const before = loads();
    fireEvent.click(within(instPanel).getByRole('button', { name: '✓ Trả bài cho học viên' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Trả bài cho học viên' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/admin/instructor/reviews/rev-1/deliver',
      { instructor_note: 'Cố lên' },
    ));

    // Delivering reloads the essay, which unmounts the panel for a moment.
    await waitFor(() => expect(loads()).toBeGreaterThan(before));
    fireEvent.click(await screen.findByRole('button', { name: '↩ Trả lại hàng đợi' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Trả lại hàng đợi' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/admin/instructor/reviews/rev-1/release',
      {},
    ));
  });
});
