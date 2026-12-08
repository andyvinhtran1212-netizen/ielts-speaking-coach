import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminVocabularySetEditor } from '@/app/(authed-admin)/(vocab)/admin/vocab/sets/sets-console';
import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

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
    const assignMock = vi.fn();
    vi.stubGlobal('location', { ...window.location, href: 'https://app.invalid/admin/writing/grade?essay_id=essay-s081', assign: assignMock });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (url: string) => {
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
        }),
        post,
      },
    });

    render(<AdminWritingGradeBehavior />);
    const deliverBtn = await screen.findByRole('button', { name: '✓ Trả bài cho học viên' });
    fireEvent.change(screen.getByLabelText('Tin nhắn cho học viên (tùy chọn)'), { target: { value: 'Làm tốt lắm' } });
    fireEvent.click(deliverBtn);

    const deliverDialog = screen.getByRole('alertdialog');
    expect(within(deliverDialog).getByText('Deliver bài cho Trần Bình?')).toBeTruthy();
    expect(within(deliverDialog).getByText(/Làm tốt lắm/)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(within(deliverDialog).getByRole('button', { name: 'Deliver bài' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/instructor/reviews/rev-1/deliver', { instructor_note: 'Làm tốt lắm' }));

    fireEvent.click(await screen.findByRole('button', { name: '↩ Release claim' }));
    const releaseDialog = screen.getByRole('alertdialog');
    expect(within(releaseDialog).getByText('Release claim bài này?')).toBeTruthy();
    fireEvent.click(within(releaseDialog).getByRole('button', { name: 'Huỷ' }));
    expect(post).toHaveBeenCalledTimes(1);

    fireEvent.click(await screen.findByRole('button', { name: '↩ Release claim' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Release claim' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/instructor/reviews/rev-1/release', {}));
    expect(window.confirm).not.toHaveBeenCalled();
  });
});
