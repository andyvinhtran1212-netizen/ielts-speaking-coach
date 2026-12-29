import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminVocabContent } from '@/app/(authed-admin)/(vocab)/admin/vocab/content/admin-vocab-content';
import { DEFAULT_RELOAD_FAILED_WARNING } from '@/lib/admin-vocab-content-model.mjs';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1232' }) }));
vi.mock('@/components/vocabulary-audio-button', () => ({
  VocabularyAudioButton: ({ children }: { children: string }) => <button type="button">{children}</button>,
}));

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const CUSTOM_WARN = 'Cảnh báo tùy chỉnh từ máy chủ: chưa nạp lại.';

const word1 = {
  id: ID1, slug: 'holistic', headword: 'Holistic', category: 'health', level: 'B2',
  part_of_speech: 'adj', pronunciation: '', gloss_vi: 'toàn diện',
  audio_headword: '', audio_example: '', audio_status: 'pending', updated_at: '2026-12-27T00:00:00Z',
};
const word2 = {
  id: ID2, slug: 'resilient', headword: 'Resilient', category: 'health', level: 'B2',
  part_of_speech: 'adj', pronunciation: '', gloss_vi: 'kiên cường',
  audio_headword: '', audio_example: '', audio_status: 'pending', updated_at: '2026-12-27T00:00:00Z',
};
const detail = (w: typeof word1, overrides: Record<string, unknown> = {}) => ({
  ...w, syllables: '', definition_en: '', definition_vi: '', example: '', register: '',
  common_error: '', memory_hook: '', source: '', group: '', body_html: '',
  synonyms: [], antonyms: [], collocations: [], related_words: [], word_family: [],
  ...overrides,
});
const TOPIC_ID = '00000000-0000-4000-8000-000000000001';
const topic = { id: TOPIC_ID, slug: 'health', title: 'Health', skill_area: 'vocab', title_vi: 'Sức khỏe', description: null, order: 1, is_published: true };
const listPage = (words = [word1, word2]) => ({ words, total: words.length, limit: 50, offset: 0 });
const importBlock = {
  index: 0, headword: 'Novel', slug: 'novel', parsed_data: { category: 'health' },
  action: 'created', db_action: 'created', validation_errors: [],
};

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

function setupApi(overrides: Record<string, unknown> = {}) {
  const api = {
    get: vi.fn(async (path: string) => {
      if (path.startsWith('/admin/content-topics')) return [topic];
      if (path === `/admin/vocabulary/${ID1}`) return detail(word1);
      if (path.startsWith('/admin/vocabulary?')) return listPage();
      throw new Error(`Unexpected GET ${path}`);
    }),
    patch: vi.fn(async () => detail(word1)),
    delete: vi.fn(async () => ({ id: ID1, message: 'Đã xóa' })),
    post: vi.fn(async () => ({ deleted_count: 2, not_found: [] })),
    upload: vi.fn(async (path: string) => {
      if (path.includes('dry_run=true')) {
        return {
          dry_run: true, blocks: [{ ...importBlock, action: null }], validation_errors: [],
          committed_ids: [], duplicate_slugs: [],
          summary: { total: 1, created: 0, updated: 0, errors: 0, forecast_created: 1, forecast_updated: 0 },
        };
      }
      return {
        dry_run: false, blocks: [{ ...importBlock, db_action: null }], validation_errors: [],
        committed_ids: ['novel'], duplicate_slugs: [],
        summary: { total: 1, created: 1, updated: 0, errors: 0, forecast_created: 0, forecast_updated: 0 },
      };
    }),
    ...overrides,
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  return api;
}

describe('Mục 1232 — admin vocab reload_failed / reload_warning banners', () => {
  it('shows warning banner on edit (PATCH) with server warning and without resending', async () => {
    const api = setupApi({
      patch: vi.fn(async () => detail(word1, { reload_failed: true, reload_warning: CUSTOM_WARN })),
    });
    render(<AdminVocabContent />);
    const row = (await screen.findByText('Holistic')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Nghĩa ngắn tiếng Việt'), { target: { value: 'toàn diện mới' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));

    const banner = await screen.findByRole('alert');
    expect(banner.className).toContain('is-warning');
    expect(banner.textContent).toContain('Đã lưu và đọc lại vocab card chuẩn từ backend.');
    expect(banner.textContent).toContain(CUSTOM_WARN);
    expect(api.patch).toHaveBeenCalledTimes(1);
  });

  it('keeps green success banner when edit has no reload_failed', async () => {
    const api = setupApi();
    render(<AdminVocabContent />);
    const row = (await screen.findByText('Holistic')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Nghĩa ngắn tiếng Việt'), { target: { value: 'toàn diện mới' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));

    const banner = await screen.findByRole('status');
    expect(banner.className).toContain('is-success');
    expect(banner.textContent).toBe('Đã lưu và đọc lại vocab card chuẩn từ backend.');
    expect(api.patch).toHaveBeenCalledTimes(1);
  });

  it('treats wrong-type reload_failed as no warning and wrong-type reload_warning as default warning', async () => {
    const api1 = setupApi({
      patch: vi.fn(async () => detail(word1, { reload_failed: 'true', reload_warning: CUSTOM_WARN })),
    });
    render(<AdminVocabContent />);
    fireEvent.click(within((await screen.findByText('Holistic')).closest('tr') as HTMLElement).getByRole('button', { name: 'Sửa' }));
    const d1 = await screen.findByRole('dialog');
    fireEvent.change(within(d1).getByLabelText('Nghĩa ngắn tiếng Việt'), { target: { value: 'toàn diện mới' } });
    fireEvent.click(within(d1).getByRole('button', { name: 'Lưu thay đổi' }));
    const okBanner = await screen.findByRole('status');
    expect(okBanner.className).toContain('is-success');
    expect(okBanner.textContent).not.toContain(CUSTOM_WARN);
    expect(api1.patch).toHaveBeenCalledTimes(1);
    cleanup();

    const api2 = setupApi({
      patch: vi.fn(async () => detail(word1, { reload_failed: true, reload_warning: 123 })),
    });
    render(<AdminVocabContent />);
    fireEvent.click(within((await screen.findByText('Holistic')).closest('tr') as HTMLElement).getByRole('button', { name: 'Sửa' }));
    const d2 = await screen.findByRole('dialog');
    fireEvent.change(within(d2).getByLabelText('Nghĩa ngắn tiếng Việt'), { target: { value: 'toàn diện mới' } });
    fireEvent.click(within(d2).getByRole('button', { name: 'Lưu thay đổi' }));
    const warnBanner = await screen.findByRole('alert');
    expect(warnBanner.className).toContain('is-warning');
    expect(warnBanner.textContent).toContain('Đã lưu và đọc lại vocab card chuẩn từ backend.');
    expect(warnBanner.textContent).toContain(DEFAULT_RELOAD_FAILED_WARNING);
    expect(api2.patch).toHaveBeenCalledTimes(1);
  });

  it('shows warning banner on single DELETE with default warning when server omits text', async () => {
    const api = setupApi({
      delete: vi.fn(async () => ({ id: ID1, message: 'Đã xóa', reload_failed: true })),
    });
    render(<AdminVocabContent />);
    const row = (await screen.findByText('Holistic')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Xóa' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

    const banner = await screen.findByRole('alert');
    expect(banner.className).toContain('is-warning');
    expect(banner.textContent).toContain('Đã xóa “Holistic” và đọc lại trang chuẩn từ backend.');
    expect(banner.textContent).toContain(DEFAULT_RELOAD_FAILED_WARNING);
    expect(api.delete).toHaveBeenCalledTimes(1);
  });

  it('appends warning to partial bulk-delete warning and full bulk-delete warning', async () => {
    const api = setupApi({
      post: vi.fn(async () => ({ deleted_count: 1, not_found: [ID2], reload_failed: true, reload_warning: CUSTOM_WARN })),
    });
    render(<AdminVocabContent />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn Holistic' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Resilient' }));
    fireEvent.click(screen.getByRole('button', { name: 'Xóa (2)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

    const banner = await screen.findByRole('alert');
    expect(banner.className).toContain('is-warning');
    expect(banner.textContent).toContain('1 card đã được thay đổi hoặc xóa trước thao tác này.');
    expect(banner.textContent).toContain(CUSTOM_WARN);
    expect(api.post).toHaveBeenCalledTimes(1);
    cleanup();

    const apiFull = setupApi({
      post: vi.fn(async () => ({ deleted_count: 2, not_found: [], reload_failed: true, reload_warning: CUSTOM_WARN })),
    });
    render(<AdminVocabContent />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn Holistic' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Resilient' }));
    fireEvent.click(screen.getByRole('button', { name: 'Xóa (2)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

    const fullBanner = await screen.findByRole('alert');
    expect(fullBanner.className).toContain('is-warning');
    expect(fullBanner.textContent).toContain('Đã xóa 2 từ và đọc lại trang chuẩn từ backend.');
    expect(fullBanner.textContent).toContain(CUSTOM_WARN);
    expect(apiFull.post).toHaveBeenCalledTimes(1);
  });

  it('shows warning banner on import commit with reload_failed', async () => {
    const api = setupApi({
      upload: vi.fn(async (path: string) => {
        if (path.includes('dry_run=true')) {
          return {
            dry_run: true, blocks: [{ ...importBlock, action: null }], validation_errors: [],
            committed_ids: [], duplicate_slugs: [],
            summary: { total: 1, created: 0, updated: 0, errors: 0, forecast_created: 1, forecast_updated: 0 },
          };
        }
        return {
          dry_run: false, blocks: [{ ...importBlock, db_action: null }], validation_errors: [],
          committed_ids: ['novel'], duplicate_slugs: [], reload_failed: true, reload_warning: CUSTOM_WARN,
          summary: { total: 1, created: 1, updated: 0, errors: 0, forecast_created: 0, forecast_updated: 0 },
        };
      }),
    });
    render(<AdminVocabContent />);
    await screen.findByText('Holistic');
    const fileInput = screen.getByLabelText(/Chọn một hoặc nhiều file/i) as HTMLInputElement;
    const mdFile = new File(['---\nheadword: Novel\n---'], 'novel.md', { type: 'text/markdown' });
    Object.defineProperty(mdFile, 'text', { value: async () => '---\nheadword: Novel\n---' });
    fireEvent.change(fileInput, { target: { files: [mdFile] } });
    const saveBtn = await screen.findByRole('button', { name: 'Lưu vào thư viện' });
    await waitFor(() => expect((saveBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(saveBtn);

    const banner = await screen.findByRole('alert');
    expect(banner.className).toContain('is-warning');
    expect(banner.textContent).toContain('Đã lưu 1 từ mới và cập nhật 0 từ; trang danh sách đã được đọc lại từ backend.');
    expect(banner.textContent).toContain(CUSTOM_WARN);
    expect(api.upload).toHaveBeenCalledTimes(2);
  });

  it('keeps red error banner AND appends warning when list reload fails after write ACK (edit, single delete, bulk delete, import)', async () => {
    // 1. Edit
    let listCalls = 0;
    setupApi({
      get: vi.fn(async (path: string) => {
        if (path.startsWith('/admin/content-topics')) return [topic];
        if (path === `/admin/vocabulary/${ID1}`) return detail(word1);
        if (path.startsWith('/admin/vocabulary?')) {
          listCalls += 1;
          if (listCalls === 1) return listPage();
          throw new Error('list down');
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
      patch: vi.fn(async () => detail(word1, { reload_failed: true, reload_warning: CUSTOM_WARN })),
    });
    render(<AdminVocabContent />);
    fireEvent.click(within((await screen.findByText('Holistic')).closest('tr') as HTMLElement).getByRole('button', { name: 'Sửa' }));
    const editDialog = await screen.findByRole('dialog');
    fireEvent.change(within(editDialog).getByLabelText('Nghĩa ngắn tiếng Việt'), { target: { value: 'toàn diện mới' } });
    fireEvent.click(within(editDialog).getByRole('button', { name: 'Lưu thay đổi' }));
    const editErr = await screen.findByRole('alert');
    expect(editErr.className).toContain('is-error');
    expect(editErr.textContent).toContain(CUSTOM_WARN);
    cleanup();

    // 2. Single delete
    listCalls = 0;
    setupApi({
      get: vi.fn(async (path: string) => {
        if (path.startsWith('/admin/content-topics')) return [topic];
        if (path.startsWith('/admin/vocabulary?')) {
          listCalls += 1;
          if (listCalls === 1) return listPage();
          throw new Error('list down');
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
      delete: vi.fn(async () => ({ id: ID1, message: 'Đã xóa', reload_failed: true, reload_warning: CUSTOM_WARN })),
    });
    render(<AdminVocabContent />);
    fireEvent.click(within((await screen.findByText('Holistic')).closest('tr') as HTMLElement).getByRole('button', { name: 'Xóa' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    const delErr = await screen.findByRole('alert');
    expect(delErr.className).toContain('is-error');
    expect(delErr.textContent).toContain(CUSTOM_WARN);
    cleanup();

    // 3. Bulk delete
    listCalls = 0;
    setupApi({
      get: vi.fn(async (path: string) => {
        if (path.startsWith('/admin/content-topics')) return [topic];
        if (path.startsWith('/admin/vocabulary?')) {
          listCalls += 1;
          if (listCalls === 1) return listPage();
          throw new Error('list down');
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
      post: vi.fn(async () => ({ deleted_count: 2, not_found: [], reload_failed: true, reload_warning: CUSTOM_WARN })),
    });
    render(<AdminVocabContent />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Chọn Holistic' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Resilient' }));
    fireEvent.click(screen.getByRole('button', { name: 'Xóa (2)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    const bulkErr = await screen.findByRole('alert');
    expect(bulkErr.className).toContain('is-error');
    expect(bulkErr.textContent).toContain(CUSTOM_WARN);
    cleanup();

    // 4. Import
    listCalls = 0;
    setupApi({
      get: vi.fn(async (path: string) => {
        if (path.startsWith('/admin/content-topics')) return [topic];
        if (path.startsWith('/admin/vocabulary?')) {
          listCalls += 1;
          if (listCalls === 1) return listPage();
          throw new Error('list down');
        }
        throw new Error(`Unexpected GET ${path}`);
      }),
      upload: vi.fn(async (path: string) => {
        if (path.includes('dry_run=true')) {
          return {
            dry_run: true, blocks: [{ ...importBlock, action: null }], validation_errors: [],
            committed_ids: [], duplicate_slugs: [],
            summary: { total: 1, created: 0, updated: 0, errors: 0, forecast_created: 1, forecast_updated: 0 },
          };
        }
        return {
          dry_run: false, blocks: [{ ...importBlock, db_action: null }], validation_errors: [],
          committed_ids: ['novel'], duplicate_slugs: [], reload_failed: true, reload_warning: CUSTOM_WARN,
          summary: { total: 1, created: 1, updated: 0, errors: 0, forecast_created: 0, forecast_updated: 0 },
        };
      }),
    });
    render(<AdminVocabContent />);
    await screen.findByText('Holistic');
    const fileInput = screen.getByLabelText(/Chọn một hoặc nhiều file/i) as HTMLInputElement;
    const mdFile = new File(['---\nheadword: Novel\n---'], 'novel.md', { type: 'text/markdown' });
    Object.defineProperty(mdFile, 'text', { value: async () => '---\nheadword: Novel\n---' });
    fireEvent.change(fileInput, { target: { files: [mdFile] } });
    const saveBtn = await screen.findByRole('button', { name: 'Lưu vào thư viện' });
    await waitFor(() => expect((saveBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(saveBtn);
    const impErr = await screen.findByRole('alert');
    expect(impErr.className).toContain('is-error');
    expect(impErr.textContent).toContain(CUSTOM_WARN);
  });
});
