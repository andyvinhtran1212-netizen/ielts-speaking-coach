import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminReadingContent } from '@/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/reading/content');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
});

function makeUploadApi(dryRunResponse: Record<string, unknown>, commitResponse: Record<string, unknown>, canonicalRow: Record<string, unknown>) {
  const upload = vi.fn(async (path: string) => {
    if (path.includes('dry_run=true')) return dryRunResponse;
    return commitResponse;
  });
  const get = vi.fn(async (path: string) => {
    if (path.includes('identity=')) {
      return { items: [canonicalRow], total: 1, limit: 1, offset: 0 };
    }
    return { items: [canonicalRow], total: 1, limit: 25, offset: 0 };
  });
  return { upload, get, patch: vi.fn(), post: vi.fn(), delete: vi.fn() };
}

it('1251: new L3 bundle import defaults to exam_only, allows choosing library, and reports real visibility', async () => {
  const dryRun = {
    dry_run: true,
    parsed_data: { content_type: 'reading_full_test', library: 'l3_test', test_id: 'AVR-1251', title: 'Test 1251', published: true },
    validation_errors: [],
    warnings: [],
    existing_test: null,
  };
  const commit = {
    dry_run: false,
    validation_errors: [],
    warnings: [],
    committed_id: 'uuid-1251',
    action: 'created',
    status: 'published',
    is_public: false,
    exam_only: true,
  };
  const canonical = { id: 'uuid-1251', slug: 'AVR-1251', library: 'l3_test', title: 'Test 1251', status: 'published', is_public: false, exam_only: true, locked: false, share_active: false };
  const api = makeUploadApi(dryRun, commit, canonical);
  (window as any).api = api;

  render(<AdminReadingContent />);
  const testInput = screen.getByLabelText(/^Tệp đề/);
  const solInput = screen.getByLabelText(/^Tệp giải/);
  fireEvent.change(testInput, { target: { files: [new File(['# T'], 'test.md', { type: 'text/markdown' })] } });
  fireEvent.change(solInput, { target: { files: [new File(['# S'], 'sol.md', { type: 'text/markdown' })] } });

  const examOnlyRadio = await screen.findByRole('radio', { name: /Chỉ dùng trong kỳ thi/ });
  const libraryRadio = screen.getByRole('radio', { name: /Đưa ra thư viện/ });
  expect((examOnlyRadio as HTMLInputElement).checked).toBe(true);
  expect((libraryRadio as HTMLInputElement).checked).toBe(false);
  expect(screen.getByText(/Học viên không thấy trong thư viện/)).toBeTruthy();
  expect(screen.getByText(/Học viên tự luyện được ngay sau khi lưu/)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Lưu và xác minh' }));
  const banner = await screen.findByRole('status');
  expect(api.upload).toHaveBeenLastCalledWith(
    '/admin/reading/content/import-bundle?dry_run=false&published=true&audience=exam_only',
    expect.any(FormData),
  );
  expect(banner.textContent).toContain('đang ẩn — chỉ dùng trong kỳ thi');
});

it('1251: new L3 import with library selected sends audience=library and handles open-failed notice', async () => {
  const dryRun = {
    dry_run: true,
    parsed_data: { content_type: 'reading_full_test', library: 'l3_test', test_id: 'AVR-1251-LIB', title: 'Test Lib', published: true },
    validation_errors: [],
    warnings: [],
    existing_test: null,
  };
  const commit = {
    dry_run: false,
    validation_errors: [],
    warnings: ['Đề đã lưu, chưa mở công khai. Hãy kiểm tra và mở công khai trong thư viện Reading.'],
    committed_id: 'uuid-lib',
    action: 'created',
    status: 'published',
    is_public: false,
    exam_only: true,
  };
  const canonical = { id: 'uuid-lib', slug: 'AVR-1251-LIB', library: 'l3_test', title: 'Test Lib', status: 'published', is_public: false, exam_only: true, locked: false, share_active: false };
  const api = makeUploadApi(dryRun, commit, canonical);
  (window as any).api = api;

  render(<AdminReadingContent />);
  const singleInput = screen.getByLabelText(/Chọn tệp Markdown/);
  fireEvent.change(singleInput, { target: { files: [new File(['---'], 'l3.md', { type: 'text/markdown' })] } });

  const libraryRadio = await screen.findByRole('radio', { name: /Đưa ra thư viện/ });
  fireEvent.click(libraryRadio);
  fireEvent.click(screen.getByRole('button', { name: 'Lưu và xác minh' }));

  const banner = await screen.findByRole('status');
  expect(api.upload).toHaveBeenLastCalledWith(
    '/admin/reading/content/import?dry_run=false&audience=library',
    expect.any(FormData),
  );
  expect(banner.textContent).toContain('đã lưu, chưa mở');
  expect(banner.textContent).toContain('đang ẩn');
});

it.each([
  [false, 'đang ẩn'],
  [true, 'đang công khai'],
])('1251: existing published L3 (is_public=%s) hides radios and shows keep-visibility note', async (isPublic, label) => {
  const dryRun = {
    dry_run: true,
    parsed_data: { content_type: 'reading_full_test', library: 'l3_test', test_id: 'AVR-EXIST', title: 'Existing Test', published: false },
    validation_errors: [],
    warnings: [],
    existing_test: { id: 'uuid-exist', status: 'published', is_public: isPublic, exam_only: !isPublic },
  };
  const commit = {
    dry_run: false,
    validation_errors: [],
    warnings: [],
    committed_id: 'uuid-exist',
    action: 'updated',
    status: 'published',
    is_public: isPublic,
    exam_only: !isPublic,
  };
  const canonical = { id: 'uuid-exist', slug: 'AVR-EXIST', library: 'l3_test', title: 'Existing Test', status: 'published', is_public: isPublic, exam_only: !isPublic, locked: false, share_active: false };
  const api = makeUploadApi(dryRun, commit, canonical);
  (window as any).api = api;

  render(<AdminReadingContent />);
  const singleInput = screen.getByLabelText(/Chọn tệp Markdown/);
  fireEvent.change(singleInput, { target: { files: [new File(['---'], 'l3.md', { type: 'text/markdown' })] } });

  const note = await screen.findByText(`Đề này đã có. Lưu lại giữ nguyên quyền xem: ${label}`);
  expect(note).toBeTruthy();
  expect(screen.queryByRole('radio', { name: /Chỉ dùng trong kỳ thi/ })).toBeNull();
  expect(screen.queryByRole('radio', { name: /Đưa ra thư viện/ })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Lưu và xác minh' }));
  await screen.findByRole('status');
  expect(api.upload).toHaveBeenLastCalledWith(
    '/admin/reading/content/import?dry_run=false',
    expect.any(FormData),
  );
});

it('1251: L1 preview never renders audience radios', async () => {
  const dryRun = {
    dry_run: true,
    parsed_data: { content_type: 'reading_passage_l1', library: 'l1_vocab', slug: 'l1-slug', title: 'L1', published: false },
    validation_errors: [],
    warnings: [],
  };
  const canonical = { id: 'uuid-l1', slug: 'l1-slug', library: 'l1_vocab', title: 'L1', status: 'draft', is_public: false, locked: false, share_active: false };
  const api = makeUploadApi(dryRun, dryRun, canonical);
  (window as any).api = api;

  render(<AdminReadingContent />);
  fireEvent.change(screen.getByLabelText(/Chọn tệp Markdown/), { target: { files: [new File(['---'], 'l1.md', { type: 'text/markdown' })] } });

  await screen.findByText('Sẵn sàng lưu vào thư viện');
  expect(screen.queryByRole('radio', { name: /Chỉ dùng trong kỳ thi/ })).toBeNull();
});

it('1251: choosing another file goes back to exam_only', async () => {
  const dryRun = {
    dry_run: true,
    parsed_data: { content_type: 'reading_full_test', library: 'l3_test', test_id: 'AVR-NEXT', title: 'Next', published: true },
    validation_errors: [],
    warnings: [],
    existing_test: null,
  };
  (window as any).api = makeUploadApi(dryRun, dryRun, {});

  render(<AdminReadingContent />);
  const input = screen.getByLabelText(/Chọn tệp Markdown/); // its label shows the file name afterwards
  const pick = (name: string) => fireEvent.change(input, { target: { files: [new File(['---'], name, { type: 'text/markdown' })] } });
  pick('a.md');
  const library = await screen.findByRole('radio', { name: /Đưa ra thư viện/ });
  fireEvent.click(library);
  expect((library as HTMLInputElement).checked).toBe(true);

  pick('b.md');
  const examOnly = await screen.findByRole('radio', { name: /Chỉ dùng trong kỳ thi/ });
  expect((examOnly as HTMLInputElement).checked).toBe(true);
});

it('1251: an existing test whose visibility could not be read is not called hidden', async () => {
  const dryRun = {
    dry_run: true,
    parsed_data: { content_type: 'reading_full_test', library: 'l3_test', test_id: 'AVR-EXIST', title: 'Existing', published: true },
    validation_errors: [],
    warnings: [],
    existing_test: { id: 'uuid-exist', status: 'published', is_public: null, exam_only: null },
  };
  (window as any).api = makeUploadApi(dryRun, dryRun, {});

  render(<AdminReadingContent />);
  fireEvent.change(screen.getByLabelText(/Chọn tệp Markdown/), { target: { files: [new File(['---'], 'l3.md', { type: 'text/markdown' })] } });

  expect(await screen.findByText(/Đề này đã có.*chưa đọc được/)).toBeTruthy();
  expect(screen.queryByText(/: đang ẩn/)).toBeNull();
});

it.each([
  ['published: false', { published: false }, null],
  ['no published line', {}, null],
  ['a stored draft', { published: false }, { id: 'uuid-draft', status: 'draft', is_public: false, exam_only: true }],
])('1251: a single file with %s offers no library choice and says it stays a draft', async (_label, extra, existing) => {
  const dryRun = {
    dry_run: true,
    parsed_data: { content_type: 'reading_full_test', library: 'l3_test', test_id: 'AVR-DRAFT', title: 'Draft Test', ...extra },
    validation_errors: [],
    warnings: [],
    existing_test: existing,
  };
  const commit = {
    dry_run: false, validation_errors: [], warnings: [], committed_id: 'uuid-draft',
    action: 'created', status: 'draft', is_public: false, exam_only: true,
  };
  const canonical = { id: 'uuid-draft', slug: 'AVR-DRAFT', library: 'l3_test', title: 'Draft Test', status: 'draft', is_public: false, exam_only: true, locked: false, share_active: false };
  const api = makeUploadApi(dryRun, commit, canonical);
  (window as any).api = api;

  render(<AdminReadingContent />);
  fireEvent.change(screen.getByLabelText(/Chọn tệp Markdown/), { target: { files: [new File(['---'], 'l3.md', { type: 'text/markdown' })] } });

  expect((await screen.findByRole('status')).textContent).toMatch(/lưu xong đề là bản nháp/);
  expect(screen.queryByRole('radio')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Lưu và xác minh' }));
  expect(await screen.findByText(/Đã tạo “Draft Test” \(bản nháp, học viên chưa thấy\)/)).toBeTruthy();
  expect(api.upload).toHaveBeenLastCalledWith(
    '/admin/reading/content/import?dry_run=false&audience=exam_only',
    expect.any(FormData),
  );
});

it('1251: a bundle is always saved as published, so the choice stays even when the check says published=false', async () => {
  const dryRun = {
    dry_run: true,
    parsed_data: { content_type: 'reading_full_test', library: 'l3_test', test_id: 'AVR-BUN', title: 'Bundle', published: false },
    validation_errors: [],
    warnings: [],
    existing_test: null,
  };
  (window as any).api = makeUploadApi(dryRun, dryRun, {});
  render(<AdminReadingContent />);
  fireEvent.change(screen.getByLabelText(/^Tệp đề/), { target: { files: [new File(['# T'], 'test.md', { type: 'text/markdown' })] } });
  fireEvent.change(screen.getByLabelText(/^Tệp giải/), { target: { files: [new File(['# S'], 'sol.md', { type: 'text/markdown' })] } });
  expect(await screen.findByRole('radio', { name: /Đưa ra thư viện/ })).toBeTruthy();
});
