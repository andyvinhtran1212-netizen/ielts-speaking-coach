import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminVocabularySetEditor } from '@/app/(authed-admin)/(vocab)/admin/vocab/sets/sets-console';
import { AdminVocabPilotMetrics } from '@/app/(authed-admin)/(vocab)/admin/vocab/pilot-metrics/admin-vocab-pilot-metrics';
import { AdminVocabStats } from '@/app/(authed-admin)/(vocab)/admin/vocab/stats/admin-vocab-stats';
import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';
import { InstructorGrade } from '@/app/(authed-instructor-grade)/instructor/grade/instructor-grade';

const nav = vi.hoisted(() => ({
  params: new URLSearchParams({ essay_id: 'essay-s081' }),
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ replace: nav.replace, push: nav.push }),
}));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-s081', email: 'admin@example.test' }),
}));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: async () => ({ id: 'admin-s081', role: 'instructor', email: 'teacher@example.test' }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-s081' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const card = {
  id: 'card-1',
  headword: 'coherent',
  slug: 'coherent',
  category: 'writing',
  gloss_vi: 'mạch lạc',
  example: 'A coherent essay.',
  pronunciation: '',
  definition_en: '',
  level: 'B2',
  part_of_speech: 'adj',
  audio_headword: '',
  audio_example: '',
};

const vocabSet = {
  id: 'set-s081',
  title: 'Bộ từ Writing',
  description: 'Mô tả',
  status: 'published',
  version: 3,
  published_revision: 1,
  library: false,
  course_ids: ['course-1'],
  cohort_ids: [],
  card_ids: [card.id],
  cards: [card],
  progress: [],
  mode_counts: { flashcards: 1, learn: 1, cloze: 1, test: 1 },
};

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  nav.params = new URLSearchParams({ essay_id: 'essay-s081' });
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
  vi.spyOn(window, 'confirm').mockImplementation(() => {
    throw new Error('window.confirm must not be called');
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('K-D52-S081 ConfirmDialog guards on AdminVocabularySetEditor and AdminWritingGradeBehavior', () => {
  it('requires ConfirmDialog approval before archiving a vocabulary set and reports student audience on publish', async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (url: string) => {
          if (url.endsWith('/outcomes')) return { learners: [] };
          if (url.includes('/cards')) return { cards: [card] };
          if (url.endsWith('/set-s081')) return vocabSet;
          return { sets: [vocabSet], courses: [{ id: 'course-1', name: 'Lớp IELTS Foundation' }], cohorts: [] };
        }),
        post: vi.fn(async (url: string, body: unknown) => {
          posts.push({ url, body });
          return { ...vocabSet, status: 'archived', version: 4 };
        }),
      },
    });

    render(<AdminVocabularySetEditor setId="set-s081" />);
    const publishBtn = await screen.findByRole('button', { name: 'Lưu và xuất bản' });
    await screen.findByText('Lớp IELTS Foundation');
    fireEvent.click(publishBtn);
    const publishDialog = screen.getByRole('alertdialog');
    expect(within(publishDialog).getByText(/Xuất bản bộ "Bộ từ Writing"\?/)).toBeTruthy();
    expect(within(publishDialog).getByText(/1 từ cho Lớp IELTS Foundation/)).toBeTruthy();
    fireEvent.click(within(publishDialog).getByRole('button', { name: 'Huỷ' }));
    expect(posts).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Lưu trữ bộ' }));
    const archiveDialog = screen.getByRole('alertdialog');
    expect(within(archiveDialog).getByText(/Lưu trữ bộ "Bộ từ Writing"\?/)).toBeTruthy();
    expect(posts).toHaveLength(0);

    fireEvent.click(within(archiveDialog).getByRole('button', { name: 'Huỷ' }));
    expect(posts).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Lưu trữ bộ' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Lưu trữ bộ' }));
    await screen.findByText('Đã lưu trữ. Lịch sử các phiên học được giữ lại.');
    expect(posts).toEqual([
      { url: '/admin/vocabulary-sets/set-s081/publication', body: { expected_version: 3, action: 'archive' } },
    ]);
  });

  it('replaces window.confirm for save-before-copy and dirty regrade in AdminWritingGradeBehavior', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const essay = {
      id: 'essay-s081',
      status: 'reviewed',
      task_type: 'task2',
      grading_tier: 'standard',
      analysis_level: 3,
      essay_text: 'Owned essay text.',
      student: { student_code: 'HV-81', full_name: 'Nguyễn Văn An' },
      feedback: { overall_band_score: 7, feedback_json: { overallBandScoreSummary: 'Initial summary.' } },
    };
    const get = vi.fn(async (url: string) => (url.endsWith('/render')
      ? { html: '<p>Saved summary</p>', plain_text: 'Saved summary' }
      : { ...essay, feedback: { overall_band_score: 7, feedback_json: { overallBandScoreSummary: 'Saved summary' } } }));
    const patch = vi.fn(async () => ({ essay_id: 'essay-s081', status: 'reviewed' }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByRole('button', { name: /Lưu & duyệt/ });

    // Create a local dirty edit.
    fireEvent.click(document.querySelector('#section-overview .btn-edit')!);
    fireEvent.change(document.querySelector('#edit-overview textarea')!, { target: { value: 'Saved summary' } });
    fireEvent.click(document.querySelector('#edit-overview .btn-primary')!);

    // Dirty regrade asks via ConfirmDialog before opening RegradeModal.
    fireEvent.click(document.querySelector('#btn-regrade')!);
    const regradeConfirm = screen.getByRole('alertdialog');
    expect(within(regradeConfirm).getByText('Regrade sẽ XÓA chỉnh sửa chưa lưu.')).toBeTruthy();
    fireEvent.click(within(regradeConfirm).getByRole('button', { name: 'Huỷ' }));
    expect(screen.queryByRole('dialog', { name: 'Chấm lại bằng AI' })).toBeNull();

    fireEvent.click(document.querySelector('#btn-regrade')!);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Tiếp tục chấm lại' }));
    expect(await screen.findByRole('dialog', { name: 'Chấm lại bằng AI' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));

    // Copy with dirty edit asks to save first via ConfirmDialog, then saves and copies.
    fireEvent.click(document.querySelector('#btn-copy')!);
    const saveConfirm = screen.getByRole('alertdialog');
    expect(within(saveConfirm).getByText('Lưu thay đổi trước khi sao chép?')).toBeTruthy();
    expect(patch).not.toHaveBeenCalled();

    fireEvent.click(within(saveConfirm).getByRole('button', { name: 'Lưu & sao chép' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Saved summary'));
    expect(patch).toHaveBeenCalledTimes(1);
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it('replaces window.confirm for instructor deliver and instructor release in AdminWritingGradeBehavior', async () => {
    const post = vi.fn(async () => ({}));
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/admin/instructor/queue?')) {
        return [{ review: { id: 'rev-1', status: 'claimed', claimed_by: 'admin-s081', claimed_at: '2026-12-08T00:00:00Z' } }];
      }
      return {
        id: 'essay-s081',
        status: 'reviewed',
        task_type: 'task2',
        grading_tier: 'instructor',
        analysis_level: 3,
        essay_text: 'Instructor essay.',
        student: { student_code: 'HV-82', full_name: 'Trần Bình' },
        feedback: { overall_band_score: 7, feedback_json: { overallBandScoreSummary: 'Ok.' } },
      };
    });
    const assignMock = vi.fn();
    vi.stubGlobal('location', { ...window.location, href: 'https://app.invalid/admin/writing/grade?essay_id=essay-s081', assign: assignMock });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { get, post },
    });

    render(<AdminWritingGradeBehavior />);
    const deliverBtn = await screen.findByRole('button', { name: '✓ Trả bài cho học viên' });
    fireEvent.change(screen.getByLabelText('Tin nhắn cho học viên (tùy chọn)'), { target: { value: 'Làm tốt lắm' } });
    fireEvent.click(deliverBtn);

    const deliverDialog = screen.getByRole('alertdialog');
    expect(within(deliverDialog).getByText('Trả bài cho Trần Bình?')).toBeTruthy();
    expect(within(deliverDialog).getByText(/Làm tốt lắm/)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    const getCallsBeforeDeliver = get.mock.calls.length;
    fireEvent.click(within(deliverDialog).getByRole('button', { name: 'Trả bài cho học viên' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/instructor/reviews/rev-1/deliver', { instructor_note: 'Làm tốt lắm' }));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(getCallsBeforeDeliver));
    await waitFor(() => expect(screen.queryByText('Đang tải bài viết…')).toBeNull());

    fireEvent.click(await screen.findByRole('button', { name: '↩ Trả lại hàng đợi' }));
    const releaseDialog = screen.getByRole('alertdialog');
    expect(within(releaseDialog).getByText('Trả bài này lại hàng đợi?')).toBeTruthy();
    fireEvent.click(within(releaseDialog).getByRole('button', { name: 'Huỷ' }));
    expect(post).toHaveBeenCalledTimes(1);

    fireEvent.click(await screen.findByRole('button', { name: '↩ Trả lại hàng đợi' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Trả lại hàng đợi' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/instructor/reviews/rev-1/release', {}));
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it('requires ConfirmDialog approval before mutating vocab_enabled flag in AdminVocabStats', async () => {
    const targetUser = '11111111-1111-4111-8111-111111111111';
    let enabledUsers = 4;
    const post = vi.fn(async (_url: string, body: { enabled: boolean }) => {
      enabledUsers = body.enabled ? 5 : 3;
      return { ok: true, message: body.enabled ? 'Đã bật Vocab.' : 'Đã tắt Vocab.' };
    });
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/vocab/stats') {
        return { vocab_bank_total: 100, fp_reports_total: 2, fp_rate_percent: 2, users_with_vocab_enabled: enabledUsers };
      }
      return {
        period_days: 30,
        computed_at: '2026-12-08T00:00:00Z',
        activity: { total_manual_stacks: 1, total_cards_in_manual_stacks: 10, total_active_users: 5, total_reviews_all_time: 50 },
        srs_health: { rating_total_count: 10, avg_ease_factor: 2.5, cards_mastered_30plus_days: 3, cards_with_lapses: 1, rating_distribution_percent: {} },
        engagement: { avg_reviews_per_user_last_7_days: 4, avg_dau_last_30_days: 2, top_reviewed_words: [] },
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminVocabStats />);
    const input = await screen.findByLabelText('User ID');
    await screen.findByText('Người dùng đã bật');

    fireEvent.change(input, { target: { value: 'invalid-uuid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tắt Vocab' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText('User ID phải là UUID hợp lệ.')).toBeTruthy();

    fireEvent.change(input, { target: { value: targetUser } });
    fireEvent.click(screen.getByRole('button', { name: 'Tắt Vocab' }));

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Cảnh báo')).toBeTruthy();
    expect(within(dialog).getByText(targetUser)).toBeTruthy();
    expect(within(dialog).getByText(/Tắt feature flag vocab_enabled/)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ' }));
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Bật Vocab' }));
    const confirmDialog = screen.getByRole('alertdialog');
    expect(within(confirmDialog).getByText(targetUser)).toBeTruthy();
    expect(within(confirmDialog).getByText(/Bật feature flag vocab_enabled/)).toBeTruthy();
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Bật Vocab' }));

    await waitFor(() => expect(post).toHaveBeenCalledWith(
      `/admin/users/${targetUser}/vocab-flag`,
      { enabled: true },
    ));
    expect(post).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Đã bật Vocab.')).toBeTruthy();
  });

  it('requires ConfirmDialog approval before mutating pilot cohort in AdminVocabPilotMetrics', async () => {
    const targetUser = '22222222-2222-4222-8222-222222222222';
    const post = vi.fn(async (_url: string, body: { enabled: boolean }) => ({ vocab_curated_enabled: body.enabled }));
    const emptyDelayed = {
      eligible_unit_starts: 0, assessed_unit_starts: 0, attempts: 0, transfer_attempts: 0,
      followup_rate_percent: null, accuracy_percent: null, transfer_success_percent: null,
    };
    const get = vi.fn(async () => ({
      period_days: 90,
      computed_at: '2026-12-08T00:00:00Z',
      cohort: { enabled_users: 12, learners_started: 6, unit_starts: 18 },
      runtime_flags: {
        vocab_units_read: true,
        vocab_unit_attempts_write: true,
        vocab_unit_recommendations: true,
        vocab_ai_scoring: true,
      },
      immediate: { eligible_unit_starts: 10, completed_unit_starts: 8, attempts: 20, completion_rate_percent: 80, accuracy_percent: 75 },
      day7: emptyDelayed,
      day28: emptyDelayed,
      recommendations: { created: 4, opened: 2, completed: 1, dismissed: 0, open_rate_percent: 50, completion_rate_percent: 25 },
      units: [],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    render(<AdminVocabPilotMetrics />);
    const addBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Thêm vào pilot' });
    await waitFor(() => expect(addBtn.disabled).toBe(false));

    fireEvent.change(screen.getByLabelText('User ID'), { target: { value: targetUser } });
    fireEvent.click(addBtn);

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText(targetUser)).toBeTruthy();
    expect(within(dialog).getByText(/Thêm vào cohort Vocab Curated/)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ' }));
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Rút khỏi pilot' }));
    const removeDialog = screen.getByRole('alertdialog');
    expect(within(removeDialog).getByText('Cảnh báo')).toBeTruthy();
    expect(within(removeDialog).getByText(targetUser)).toBeTruthy();
    expect(within(removeDialog).getByText(/Rút khỏi cohort Vocab Curated/)).toBeTruthy();
    fireEvent.click(within(removeDialog).getByRole('button', { name: 'Rút khỏi pilot' }));

    await waitFor(() => expect(post).toHaveBeenCalledWith(
      `/admin/vocabulary/pilot-cohort/${targetUser}`,
      { enabled: false },
    ));
    expect(post).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Đã rút học viên khỏi cohort Vocab Curated.')).toBeTruthy();
  });

  it('requires ConfirmDialog approval before delivering an essay in InstructorGrade', async () => {
    nav.params = new URLSearchParams({ essay_id: 'essay-inst-1', review_id: 'rev-inst-1' });
    let delivered = false;
    const patch = vi.fn(async () => ({ essay_id: 'essay-inst-1', instructor_note: 'Nhận xét hay', status: 'reviewed' }));
    const post = vi.fn(async () => {
      delivered = true;
      return { id: 'rev-inst-1', essay_id: 'essay-inst-1', status: 'delivered' };
    });
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/instructor/essays/essay-inst-1/versions')) {
        return {
          versions: [{ version: 1, source: 'ai_pro', overall_band_score: 7.0, created_at: '2026-12-08T00:00:00Z', feedback_json: {} }],
          budget: { live_count: 1, max: 3, can_compose: true },
        };
      }
      if (url.startsWith('/instructor/reviews/queue')) {
        return [{
          essay_id: 'essay-inst-1',
          task_type: 'task2',
          student_email: 'student@local',
          review: { id: 'rev-inst-1', status: delivered ? 'delivered' : 'claimed' },
        }];
      }
      return {
        id: 'essay-inst-1',
        status: delivered ? 'delivered' : 'reviewed',
        task_type: 'task2',
        essay_text: 'Student essay body.',
        instructor_note: 'Nhận xét hay',
        student: { id: 'stu-99', full_name: 'Phạm Minh Châu', student_code: 'HV-99', target_band: 7.5 },
        feedback: { overall_band_score: 7.0, feedback_json: {} },
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<InstructorGrade />);
    const deliverBtn = await screen.findByRole('button', { name: 'Trả bài cho học viên' });
    fireEvent.click(deliverBtn);

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Trả bài cho học viên?')).toBeTruthy();
    expect(within(dialog).getByText(/Phạm Minh Châu/)).toBeTruthy();
    expect(patch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    expect(patch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(deliverBtn);
    const confirmDialog = screen.getByRole('dialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Trả bài cho học viên' }));

    await waitFor(() => expect(post).toHaveBeenCalledWith(
      '/instructor/reviews/rev-inst-1/deliver',
      { essay_id: 'essay-inst-1', instructor_note: 'Nhận xét hay' },
    ));
    expect(patch).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Đã trả bài và xác nhận trạng thái/)).toBeTruthy();
  });
});
