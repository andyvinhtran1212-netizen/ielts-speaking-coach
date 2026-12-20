import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';
import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';
import { CommentBank } from '@/components/admin/comment-bank';
import {
  COMMENT_BANK_LOCAL_NOTICE,
  COMMENT_BANK_TOO_LONG_ERROR,
  commentBankStorageKey,
} from '@/lib/comment-bank-model.mjs';

const adminIdState = vi.hoisted(() => ({ id: 'admin-teacher-1' }));
const searchParams = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-cb-1' }));

vi.mock('next/navigation', () => ({ useSearchParams: () => searchParams }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: adminIdState.id, email: 'andy@averlearning.test', role: 'admin' }),
}));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  adminIdState.id = 'admin-teacher-1';
  localStorage.clear();
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    value: {
      SECTION_RENDERERS: {},
      renderInstructorNote: (text: string) => text || '',
    },
  });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

function makeEssayPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: 'essay-cb-1',
    status: 'graded',
    task_type: 'task2',
    grading_tier: 'standard',
    analysis_level: 3,
    essay_text: 'Sample essay text.',
    student: { full_name: 'Học viên A', student_code: 'HS-01' },
    instructor_note: 'Mở bài,  kết.',
    feedback: {
      overall_band_score: 6.5,
      feedback_json: { overallBandScoreSummary: 'Good structure.' },
    },
    instructor_review: {
      id: 'ir-1',
      status: 'claimed',
      claimed_by: 'admin-teacher-1',
      instructor_note: '',
    },
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDeferredJsonFile(payload: unknown, name: string) {
  const deferred = createDeferred<string>();
  const file = new File([JSON.stringify(payload)], name, { type: 'application/json' });
  Object.defineProperty(file, 'text', {
    configurable: true,
    value: () => deferred.promise,
  });
  return { file, deferred };
}

function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') {
    return blob.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'));
    reader.readAsText(blob);
  });
}

describe('TEACHER-COMMENT-BANK-1 (D-102 #64)', () => {
  it('Writing :985 inserts at exact cursor position and Cancel ("Hủy") reverts without mutating workspace', async () => {
    const key = commentBankStorageKey('admin-teacher-1', 'writing-note');
    localStorage.setItem(key, JSON.stringify(['rất rõ ý']));

    const get = vi.fn().mockResolvedValue(makeEssayPayload());
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminWritingGradeBehavior />);

    fireEvent.click(await screen.findByRole('tab', { name: /Bài mẫu/ }));
    const noteSection = document.getElementById('section-instructor-note') as HTMLElement;
    expect(within(noteSection).queryByRole('button', { name: /Câu mẫu/ })).toBeNull();

    fireEvent.click(within(noteSection).getByRole('button', { name: /Sửa/ }));

    const textarea = within(noteSection).getByLabelText('Sửa: Note giảng viên') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Mở bài,  kết.');
    textarea.setSelectionRange(8, 8);

    fireEvent.click(within(noteSection).getByRole('button', { name: /Câu mẫu \(1\)/ }));
    expect(within(noteSection).getByText(COMMENT_BANK_LOCAL_NOTICE)).toBeTruthy();

    fireEvent.click(within(noteSection).getByRole('button', { name: 'rất rõ ý' }));
    expect(textarea.value).toBe('Mở bài, rất rõ ý kết.');

    // Cancel must discard editRaw and restore the original workspace note
    fireEvent.click(within(noteSection).getByRole('button', { name: 'Hủy' }));
    expect(within(noteSection).queryByLabelText('Sửa: Note giảng viên')).toBeNull();
    expect(noteSection.textContent).toContain('Mở bài,  kết.');
    expect(noteSection.textContent).not.toContain('rất rõ ý');
  });

  it('Writing :399 disables CommentBank when not mine and rejects overflow > 1000 chars without truncation', async () => {
    const noteKey = commentBankStorageKey('admin-teacher-1', 'writing-message');
    localStorage.setItem(noteKey, JSON.stringify(['Câu mẫu dài 20 ký tự!!']));

    // Case 1: locked by another instructor -> disabled={!mine} -> CommentBank button disabled
    const getOther = vi.fn(async (url: string) => {
      if (url.startsWith('/admin/instructor/queue')) {
        return [{ review: { id: 'ir-other', status: 'claimed', claimed_by: 'other-admin', instructor_note: '' } }];
      }
      return makeEssayPayload({ grading_tier: 'instructor' });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getOther } });

    const first = render(<AdminWritingGradeBehavior />);
    await screen.findByLabelText('Tin nhắn cho học viên (tùy chọn)');
    const panelOther = document.getElementById('instructor-panel') as HTMLElement;
    const disabledToggle = within(panelOther).getByRole('button', { name: /Câu mẫu/ }) as HTMLButtonElement;
    expect(disabledToggle.disabled).toBe(true);
    first.unmount();

    // Case 2: claimed by me + 990 chars already in #instructor-note-input -> inserting 22 chars must reject without truncating
    const getMine = vi.fn(async (url: string) => {
      if (url.startsWith('/admin/instructor/queue')) {
        return [{ review: { id: 'ir-mine', status: 'claimed', claimed_by: 'admin-teacher-1', instructor_note: 'a'.repeat(990) } }];
      }
      return makeEssayPayload({ grading_tier: 'instructor' });
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getMine } });

    render(<AdminWritingGradeBehavior />);
    const msgInput = await screen.findByLabelText('Tin nhắn cho học viên (tùy chọn)') as HTMLTextAreaElement;
    const panelMine = document.getElementById('instructor-panel') as HTMLElement;
    expect(msgInput.value.length).toBe(990);

    fireEvent.click(within(panelMine).getByRole('button', { name: /Câu mẫu \(1\)/ }));
    fireEvent.click(within(panelMine).getByRole('button', { name: 'Câu mẫu dài 20 ký tự!!' }));

    expect(within(panelMine).getByRole('alert').textContent).toBe(COMMENT_BANK_TOO_LONG_ERROR);
    expect(msgInput.value.length).toBe(990);
    expect(msgInput.value).toBe('a'.repeat(990));
  });

  it('Writing hides CommentBank tab entirely during blind grading', async () => {
    const get = vi.fn().mockResolvedValue(makeEssayPayload({ blind_grading_active: true }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText(/chế độ chấm mù/);
    expect(document.getElementById('section-instructor-note')).toBeNull();
    expect(document.getElementById('gr-note')).toBeTruthy();
    // gr-note never gets CommentBank
    const ratingSection = document.getElementById('grade-rating-panel') as HTMLElement;
    expect(within(ratingSection).queryByRole('button', { name: /Câu mẫu/ })).toBeNull();
  });

  it('CommentBank isolates localStorage by accountId + scope, saves via separate template editor, and handles valid/malformed JSON import', async () => {
    let inserted = '';
    const viewA = render(
      <CommentBank
        accountId="teacher-alpha"
        scope="writing-note"
        value=""
        onInsert={(v) => { inserted = v; }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Câu mẫu \(0\)/ }));
    fireEvent.change(screen.getByLabelText('Nhập câu mẫu chung'), { target: { value: 'Câu Alpha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Thêm câu mẫu' }));
    expect(screen.getByRole('button', { name: 'Câu Alpha' })).toBeTruthy();
    expect((screen.getByLabelText('Nhập câu mẫu chung') as HTMLInputElement).value).toBe('');

    // Import valid JSON merges and deduplicates
    const fileInput = screen.getByLabelText('Chọn tệp JSON câu mẫu') as HTMLInputElement;
    const validFile = new File([JSON.stringify(['Câu Alpha', 'Câu Beta'])], 'bank.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    await screen.findByRole('button', { name: 'Câu Beta' });
    expect(screen.getAllByRole('button', { name: 'Câu Alpha' })).toHaveLength(1);

    // Search narrows items
    fireEvent.change(screen.getByLabelText('Tìm câu mẫu'), { target: { value: 'Beta' } });
    expect(screen.queryByRole('button', { name: 'Câu Alpha' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Câu Beta' })).toBeTruthy();

    // Malformed JSON shows Vietnamese error and keeps existing items intact
    const badFile = new File(['{broken json'], 'bad.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    expect((await screen.findByRole('alert')).textContent).toMatch(/JSON/);
    fireEvent.change(screen.getByLabelText('Tìm câu mẫu'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Câu Alpha' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Câu Beta' })).toBeTruthy();

    viewA.unmount();

    // Different accountId sees empty bank
    render(
      <CommentBank
        accountId="teacher-beta"
        scope="writing-note"
        value=""
        onInsert={(v) => { inserted = v; }}
      />,
    );
    expect(screen.getByRole('button', { name: /Câu mẫu \(0\)/ })).toBeTruthy();
    expect(inserted).toBe('');
  });

  it('prevents synthetic learner-specific grading feedback from entering CommentBank storage or JSON export while preserving explicit insert', async () => {
    const learnerFeedback = 'Em Nguyễn Minh Tuấn (HS-99) viết mở bài chưa rõ luận điểm.';
    const genericTemplate = 'Cấu trúc mạch lạc, cần nêu rõ luận điểm hơn.';
    const key = commentBankStorageKey('teacher-alpha', 'writing-note');
    const capturedBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        capturedBlobs.push(blob);
        return 'blob:comment-bank-export';
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      const textareaRef = { current: null as HTMLTextAreaElement | null };
      let currentDraft = learnerFeedback;
      const onInsert = vi.fn((next: string) => { currentDraft = next; });
      const { rerender } = render(
        <div>
          <textarea
            ref={(el) => { textareaRef.current = el; }}
            aria-label="Grading draft"
            value={currentDraft}
            onChange={(e) => { currentDraft = e.target.value; }}
          />
          <CommentBank
            accountId="teacher-alpha"
            scope="writing-note"
            value={currentDraft}
            textareaRef={textareaRef}
            onInsert={onInsert}
          />
        </div>,
      );

      // Highlight learner-specific text inside the active grading field.
      const draftBox = screen.getByLabelText('Grading draft') as HTMLTextAreaElement;
      draftBox.setSelectionRange(0, 32);

      // Opening bank & clicking "Thêm câu mẫu" with empty generic editor must NOT capture learner text.
      fireEvent.click(screen.getByRole('button', { name: /Câu mẫu \(0\)/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Thêm câu mẫu' }));
      expect(screen.getByRole('alert').textContent).toMatch(/câu mẫu chung/);
      expect(localStorage.getItem(key)).toBeNull();

      // Add a generic template via the dedicated template editor and export JSON.
      fireEvent.change(screen.getByLabelText('Nhập câu mẫu chung'), { target: { value: genericTemplate } });
      fireEvent.click(screen.getByRole('button', { name: 'Thêm câu mẫu' }));
      expect(screen.getByRole('button', { name: genericTemplate })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Xuất JSON' }));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(capturedBlobs).toHaveLength(1);
      const exportedJson = await readBlobText(capturedBlobs[0]);
      expect(JSON.parse(exportedJson)).toEqual([genericTemplate]);
      expect(exportedJson).not.toContain('Nguyễn Minh Tuấn');
      expect(exportedJson).not.toContain('HS-99');
      expect(localStorage.getItem(key)).not.toContain('Nguyễn Minh Tuấn');

      // Explicit insertion from the bank into the active draft still works.
      draftBox.setSelectionRange(draftBox.value.length, draftBox.value.length);
      fireEvent.click(screen.getByRole('button', { name: genericTemplate }));
      expect(onInsert).toHaveBeenCalledWith(`${learnerFeedback}${genericTemplate}`);
      rerender(
        <div>
          <textarea
            ref={(el) => { textareaRef.current = el; }}
            aria-label="Grading draft"
            value={currentDraft}
            onChange={(e) => { currentDraft = e.target.value; }}
          />
          <CommentBank
            accountId="teacher-alpha"
            scope="writing-note"
            value={currentDraft}
            textareaRef={textareaRef}
            onInsert={onInsert}
          />
        </div>,
      );
      expect(draftBox.value).toBe(`${learnerFeedback}${genericTemplate}`);
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: origCreateObjectURL });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: origRevokeObjectURL });
    }
  });

  it('deferred JSON import re-reads latest storage to merge with concurrent save/delete and out-of-order parallel imports', async () => {
    const key = commentBankStorageKey('teacher-alpha', 'writing-note');
    localStorage.setItem(key, JSON.stringify(['Câu ban đầu', 'Câu sắp xoá']));

    render(
      <CommentBank
        accountId="teacher-alpha"
        scope="writing-note"
        value=""
        onInsert={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Câu mẫu \(2\)/ }));

    // Case (a): concurrent save + delete in the same scope while fileA is still reading.
    const fileInput = screen.getByLabelText('Chọn tệp JSON câu mẫu') as HTMLInputElement;
    const importA = makeDeferredJsonFile(['Câu nhập A'], 'a.json');
    fireEvent.change(fileInput, { target: { files: [importA.file] } });

    fireEvent.change(screen.getByLabelText('Nhập câu mẫu chung'), { target: { value: 'Câu thêm song song' } });
    fireEvent.click(screen.getByRole('button', { name: 'Thêm câu mẫu' }));
    fireEvent.click(screen.getByRole('button', { name: 'Xoá câu mẫu: Câu sắp xoá' }));
    expect(JSON.parse(localStorage.getItem(key) || '[]')).toEqual(['Câu ban đầu', 'Câu thêm song song']);

    importA.deferred.resolve(JSON.stringify(['Câu nhập A']));
    await screen.findByRole('button', { name: 'Câu nhập A' });
    expect(JSON.parse(localStorage.getItem(key) || '[]')).toEqual([
      'Câu ban đầu',
      'Câu thêm song song',
      'Câu nhập A',
    ]);
    expect(screen.queryByRole('button', { name: 'Câu sắp xoá' })).toBeNull();

    // Case (b): two parallel file reads resolving out of order (second finishes first, first finishes second).
    const slowFirst = makeDeferredJsonFile(['Từ tệp chậm'], 'slow.json');
    const fastSecond = makeDeferredJsonFile(['Từ tệp nhanh'], 'fast.json');
    fireEvent.change(fileInput, { target: { files: [slowFirst.file] } });
    fireEvent.change(fileInput, { target: { files: [fastSecond.file] } });

    fastSecond.deferred.resolve(JSON.stringify(['Từ tệp nhanh']));
    await screen.findByRole('button', { name: 'Từ tệp nhanh' });

    slowFirst.deferred.resolve(JSON.stringify(['Từ tệp chậm']));
    await screen.findByRole('button', { name: 'Từ tệp chậm' });

    expect(JSON.parse(localStorage.getItem(key) || '[]')).toEqual([
      'Câu ban đầu',
      'Câu thêm song song',
      'Câu nhập A',
      'Từ tệp nhanh',
      'Từ tệp chậm',
    ]);
    expect(screen.getByRole('button', { name: 'Từ tệp nhanh' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Từ tệp chậm' })).toBeTruthy();
  });

  it('rejects deferred JSON import if accountId or scope changes before file read finishes', async () => {
    const keyAlpha = commentBankStorageKey('teacher-alpha', 'writing-note');
    const keyBeta = commentBankStorageKey('teacher-beta', 'writing-note');
    localStorage.setItem(keyAlpha, JSON.stringify(['Alpha gốc']));
    localStorage.setItem(keyBeta, JSON.stringify(['Beta gốc']));

    const { rerender } = render(
      <CommentBank
        accountId="teacher-alpha"
        scope="writing-note"
        value=""
        onInsert={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Câu mẫu \(1\)/ }));

    const fileInput = screen.getByLabelText('Chọn tệp JSON câu mẫu') as HTMLInputElement;
    const staleImport = makeDeferredJsonFile(['Câu rò chéo tài khoản'], 'stale.json');
    fireEvent.change(fileInput, { target: { files: [staleImport.file] } });

    rerender(
      <CommentBank
        accountId="teacher-beta"
        scope="writing-note"
        value=""
        onInsert={() => {}}
      />,
    );

    staleImport.deferred.resolve(JSON.stringify(['Câu rò chéo tài khoản']));
    expect((await screen.findByRole('alert')).textContent).toMatch(/thay đổi/);
    expect(JSON.parse(localStorage.getItem(keyAlpha) || '[]')).toEqual(['Alpha gốc']);
    expect(JSON.parse(localStorage.getItem(keyBeta) || '[]')).toEqual(['Beta gốc']);
  });

  it('reports error and preserves item when Storage.setItem throws on delete', () => {
    const key = commentBankStorageKey('teacher-alpha', 'writing-note');
    localStorage.setItem(key, JSON.stringify(['Câu không thể xoá']));

    render(
      <CommentBank
        accountId="teacher-alpha"
        scope="writing-note"
        value=""
        onInsert={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Câu mẫu \(1\)/ }));

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Xoá câu mẫu: Câu không thể xoá' }));
    expect(setItemSpy).toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/Không xoá được/);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: 'Câu không thể xoá' })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(key) || '[]')).toEqual(['Câu không thể xoá']);
  });

  it('AdminMockReviews wires CommentBank on overall comment (:362) and all 9 Speaking boxes (:375)', async () => {
    const speakingKey = commentBankStorageKey('admin-teacher-1', 'mock-speaking');
    localStorage.setItem(speakingKey, JSON.stringify(['Phát âm rõ ràng.']));

    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') {
        return { exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published' }] };
      }
      if (path.endsWith('/roster')) {
        return {
          roster: [{
            sitting_id: 'sit-1',
            review_id: 'rev-1',
            student_name: 'Học viên 1',
            sitting_status: 'all_submitted',
            listening: { score: 30, max: 40, band: 7 },
            reading: { score: 28, max: 40, band: 6.5 },
            writing: { task1_wc: 160, task2_wc: 260, task1_essay_id: null, task2_essay_id: null, band: 6.5, band_is_final: true },
            speaking: { count: 1, band: 6.5, band_is_final: false },
            review_status: 'claimed',
            claimed: true,
            needs_retest: false,
            retest_flags: {},
          }],
        };
      }
      if (path.endsWith('/retest-summary')) {
        return { total_sittings: 1, reviewed_sittings: 0, needs_retest_count: 0, per_skill: { listening: 0, reading: 0, writing: 0, speaking: 0 }, students: [] };
      }
      if (path === '/admin/mock-reviews/rev-1') {
        return {
          required_skills: ['listening', 'reading', 'writing', 'speaking'],
          blankable_skills: [],
          review: {
            id: 'rev-1',
            sitting_id: 'sit-1',
            status: 'claimed',
            claimed_by: 'admin-teacher-1',
            ai_draft: {},
            final_bands: { listening: 7, reading: 6.5, writing: 6.5, speaking: 6.5 },
            per_skill_notes: { speaking: { intro: '', bands: {}, sections: [] } },
            retest_flags: {},
            examiner_comment_vi: '',
          },
          sitting: {
            id: 'sit-1',
            student_name: 'Học viên 1',
            status: 'all_submitted',
            listening_attempt_id: null,
            reading_attempt_id: null,
            essay_task1_id: null,
            essay_task2_id: null,
            speaking_session_ids: [],
            writing_submission: {},
          },
        };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminMockReviews examId="exam-1" embedded={false} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Học viên 1' }));
    await screen.findByText('Chốt band & trả kết quả');

    // Overall comment CommentBank exists
    const bandCard = document.querySelector('.mrr-band-card') as HTMLElement;
    expect(within(bandCard).getByRole('button', { name: /Câu mẫu \(0\)/ })).toBeTruthy();

    // Switch to Speaking tab -> 9 Speaking CommentBank controls present
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));
    const speakingPanel = document.querySelector('.mrr-speaking') as HTMLElement;
    const speakingTriggers = speakingPanel.querySelectorAll('[data-comment-bank-scope="mock-speaking"]');
    expect(speakingTriggers).toHaveLength(9);

    // Insert into Fluency & Coherence — Nhận xét
    const fcToggle = within(speakingPanel).getByRole('button', {
      name: 'Câu mẫu Fluency & Coherence — Nhận xét (1)',
    });
    fireEvent.click(fcToggle);
    fireEvent.click(within(speakingPanel).getByRole('button', { name: 'Phát âm rõ ràng.' }));
    const fcComment = within(speakingPanel).getAllByPlaceholderText('Nhận xét')[0] as HTMLTextAreaElement;
    expect(fcComment.value).toBe('Phát âm rõ ràng.');
  });
});
