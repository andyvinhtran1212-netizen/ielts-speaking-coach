import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AdminVocabQuizImport } from '@/app/(authed-admin)/(vocab)/admin/vocab/quiz/admin-vocab-quiz-import';
import { metadata as quizMetadata } from '@/app/(authed-admin)/(vocab)/admin/vocab/quiz/page';

const params = vi.hoisted(() => new URLSearchParams());
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));
vi.mock('@/app/(authed-admin)/(vocab)/admin/vocab/quiz/admin-grammar-revision', () => ({ AdminGrammarRevision: () => null }));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const topicId = '00000000-0000-4000-8000-000000000301';

describe('AdminVocabQuizImport Vietnamese labels (K-D52-S076)', () => {
  it('renders Vietnamese step/status/catalog labels across checking, valid, and error states while preserving pinned selectors', async () => {
    let resolveUpload!: (value: unknown) => void;
    const pendingUpload = new Promise((resolve) => { resolveUpload = resolve; });

    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/content-topics')) {
        return [{ id: topicId, slug: 'work', title: 'Work', skill_area: 'vocab', title_vi: null, description: null, order: 1, is_published: true }];
      }
      if (path.startsWith('/admin/quiz/banks')) {
        return [{ id: '00000000-0000-4000-8000-000000000302', topic_id: topicId, code: 'L02', title: 'Work Bank', skill_area: 'vocab', words_count: 15, is_published: true }];
      }
      throw new Error(`Unexpected GET: ${path}`);
    });
    const upload = vi.fn()
      .mockReturnValueOnce(pendingUpload)
      .mockResolvedValueOnce({
        dry_run: true,
        meta: { code: 'L02', title: 'Work Bank', skill_area: 'vocab' },
        questions: [{ index: 0, qid: 'Q1', item_key: 'work', type: 'mcq', skill: 'vocab', validation_errors: [{ field: 'answer', message: 'Thiếu đáp án' }] }],
        validation_errors: [{ block: 0, qid: 'Q1', field: 'answer', message: 'Thiếu đáp án' }],
        summary: { words: 15, questions: 1, errors: 1, pools: 1 },
        committed_bank_id: null,
      });

    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(), patch: vi.fn(), delete: vi.fn(), upload } });

    const { container } = render(<AdminVocabQuizImport />);

    expect(screen.getByRole('heading', { name: 'Quick‑Check Quiz', exact: true })).toBeTruthy();
    expect(quizMetadata.title).toBe('Kiểm tra nhanh Từ vựng · Quản trị');
    expect(screen.getByRole('link', { name: '← Không gian Từ vựng' }).getAttribute('href')).toBe('/admin/vocab');
    expect(screen.getByText('Chưa chọn tệp')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa tệp' })).toBeTruthy();
    expect(screen.getByText('01 · Kiểm tra')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Nhập một ngân hàng câu hỏi' })).toBeTruthy();
    expect(screen.getByText('02 · Xem trước')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Kết quả kiểm tra thử' })).toBeTruthy();
    expect(screen.getByText('Danh sách chính thức')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Ngân hàng đã có' })).toBeTruthy();

    expect(await screen.findByText('1 ngân hàng')).toBeTruthy();
    expect(screen.getByLabelText('Chủ đề (topic)')).toBeTruthy();
    const headers = Array.from(container.querySelectorAll('thead th'), (node) => node.textContent);
    expect(headers).toEqual(['Ngân hàng', 'Chủ đề', 'Số từ', 'Trạng thái', 'Thao tác']);

    for (const removed of ['01 · Validate', 'Import một bank', '02 · Preview', 'Canonical inventory', 'Banks đã có', 'Kết quả dry-run']) {
      expect(screen.queryByText(removed)).toBeNull();
    }

    fireEvent.change(screen.getByLabelText('Chủ đề (topic)'), { target: { value: topicId } });
    const fileInput = screen.getByText('File Markdown').closest('label')!.querySelector('input')!;

    // 1) Checking + Valid state (preserving pinned green banner text)
    fireEvent.change(fileInput, { target: { files: [new File(['# L02'], 'L02.md', { type: 'text/markdown' })] } });
    expect(await screen.findByText('Đang kiểm tra')).toBeTruthy();
    expect(screen.queryByText('checking')).toBeNull();

    resolveUpload({
      dry_run: true,
      meta: { code: 'L02', title: 'Work Bank', skill_area: 'vocab' },
      questions: [{ index: 0, qid: 'Q1', item_key: 'work', type: 'mcq', skill: 'vocab', validation_errors: [] }],
      validation_errors: [],
      summary: { words: 15, questions: 1, errors: 0, pools: 2 },
      committed_bank_id: null,
    });

    expect(await screen.findByText('Hợp lệ')).toBeTruthy();
    expect(screen.getByText('Không có lỗi validation. Chọn đúng topic và lưu khi sẵn sàng.')).toBeTruthy();
    expect(screen.getByText('Nhóm câu hỏi')).toBeTruthy();
    expect(screen.queryByText('valid')).toBeNull();

    // 2) Needs fix state
    fireEvent.change(fileInput, { target: { files: [new File(['bad'], 'L02-bad.md', { type: 'text/markdown' })] } });
    expect(await screen.findByText('Cần sửa')).toBeTruthy();
    expect(screen.queryByText('needs fix')).toBeNull();
  });

  it('surfaces localized one-shot write warning with a single commit request when quiz import rejects', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/content-topics')) {
        return [{ id: topicId, slug: 'work', title: 'Work', skill_area: 'vocab', title_vi: null, description: null, order: 1, is_published: true }];
      }
      if (path.startsWith('/admin/quiz/banks')) {
        return [];
      }
      throw new Error(`Unexpected GET: ${path}`);
    });
    const upload = vi.fn(async (path: string) => {
      if (path.includes('dry_run=true')) {
        return {
          dry_run: true,
          meta: { code: 'L02', title: 'Work Bank', skill_area: 'vocab' },
          questions: [{ index: 0, qid: 'Q1', item_key: 'work', type: 'mcq', skill: 'vocab', validation_errors: [] }],
          validation_errors: [],
          summary: { words: 15, questions: 1, errors: 0, pools: 1 },
          committed_bank_id: null,
        };
      }
      if (path.includes('dry_run=false')) {
        throw new Error('máy chủ quá tải');
      }
      throw new Error(`Unexpected upload: ${path}`);
    });

    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(), patch: vi.fn(), delete: vi.fn(), upload } });

    render(<AdminVocabQuizImport />);
    expect(await screen.findByText('0 ngân hàng')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Chủ đề (topic)'), { target: { value: topicId } });
    const fileInput = screen.getByText('File Markdown').closest('label')!.querySelector('input')!;
    fireEvent.change(fileInput, { target: { files: [new File(['# L02'], 'L02.md', { type: 'text/markdown' })] } });

    expect(await screen.findByText('Hợp lệ')).toBeTruthy();
    const saveButton = screen.getByRole('button', { name: 'Lưu vào hệ thống' }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);

    fireEvent.click(saveButton);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Không xác nhận được thao tác lưu: máy chủ quá tải Không tự động thử lại thao tác ghi này.');
    expect(screen.queryByText(/Không tự động retry write này/)).toBeNull();

    const commitCalls = upload.mock.calls.filter(([path]) => String(path).includes('dry_run=false'));
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0][0]).toBe(`/admin/quiz/import?dry_run=false&topic_id=${encodeURIComponent(topicId)}`);
  });

  it('renders delete bank failure inside the open confirmation dialog', async () => {
    const topicId = '11111111-1111-4111-8111-111111111111';
    const bankId = '22222222-2222-4222-8222-222222222222';
    const get = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/content-topics')) {
        return [{ id: topicId, slug: 'work', title: 'Work', skill_area: 'vocab', title_vi: null, description: null, order: 1, is_published: true }];
      }
      if (path.startsWith('/admin/quiz/banks')) {
        return [{ id: bankId, topic_id: topicId, code: 'L02', title: 'Work Bank', skill_area: 'vocab', words_count: 15, source: null, version: 1, is_published: true, updated_at: null }];
      }
      throw new Error(`Unexpected GET: ${path}`);
    });
    const del = vi.fn(async () => { throw new Error('409 bank locked'); });
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post: vi.fn(), patch: vi.fn(), delete: del, upload: vi.fn() } });

    render(<AdminVocabQuizImport />);
    expect(await screen.findByText('L02')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xóa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Xóa Quick‑Check bank?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xóa ngân hàng' }));

    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByText(/Không xác nhận được thao tác xóa: 409 bank locked/)).toBeTruthy();
  });
});
