import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminReadingContent } from '@/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content';
import { AdminReadingPreview } from '@/app/(authed-admin-reading-preview)/admin/reading/preview/admin-reading-preview';
import { AdminReadingAttempts } from '@/app/(authed-admin)/(reading-attempts)/admin/dashboard/reading-attempts/admin-reading-attempts';
import { normalizeReadingContentList, normalizeShareAck } from '@/lib/admin-reading-content-model.mjs';

const mocks = vi.hoisted(() => ({
  params: new URLSearchParams(),
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => mocks.params,
  useRouter: () => ({ replace: mocks.replace, push: vi.fn() }),
}));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1' }),
}));

const contentItem = (overrides: Record<string, unknown> = {}) => ({
  id: 'id-1',
  slug: 'item-1',
  library: 'l2_skill',
  title: 'Reading Skill One',
  status: 'published',
  difficulty_level: 'B2',
  skill_focus: 'scanning',
  topic_tags: [],
  exam_only: false,
  is_public: true,
  locked: false,
  share_active: false,
  share_expires_at: null,
  content_audit_status: 'passed',
  content_audited_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  created_at: '2026-12-01T00:00:00Z',
  ...overrides,
});

const emptyAttemptsPayload = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  data_status: 'complete',
  window_days: 30,
  window_start: '2026-11-01T00:00:00Z',
  snapshot_to: '2026-12-01T00:00:00Z',
  computed_at: '2026-12-01T00:05:00Z',
  totals: {
    submitted_all_time: 12,
    submitted_window: 5,
    auth_attempts: 3,
    anon_attempts: 2,
    auth_distinct_users: 2,
    anon_distinct_sources: 2,
    truncated: false,
  },
  band_distribution: [{ band: 6.5, count: 3 }],
  skill_performance: [
    { skill_tag: 'inference', correct: 2, total: 10, accuracy: 0.2 },
    { skill_tag: 'detail', correct: 4, total: 10, accuracy: 0.4 },
    { skill_tag: 'main_idea', correct: 9, total: 10, accuracy: 0.9 },
  ],
  time_stats: { avg_minutes: 18, median_minutes: 17, count: 5 },
  per_test: [{ test_id: 'AVR-R1', title: '<img src=x onerror=alert(1)>', attempts: 5, auth: 3, anon: 2, avg_band: 6.5 }],
  recent: [
    { submitted_at: '2026-11-30T10:00:00Z', test_title: 'AVR-R1', who: 'an@aver.test', is_anonymous: false, band: 7.0, time_minutes: 15 },
    { submitted_at: '2026-11-30T09:00:00Z', test_title: 'AVR-R1', who: 'anon-src-leak', is_anonymous: true, band: 5.5, time_minutes: 20 },
  ],
  malformed_count: 0,
  lookup_failures: [],
  ...overrides,
});

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;
let del: ReturnType<typeof vi.fn>;
let upload: ReturnType<typeof vi.fn>;
let put: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mocks.params = new URLSearchParams();
  mocks.replace.mockReset();
  window.history.replaceState(null, '', '/admin/reading/content');
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  get = vi.fn();
  post = vi.fn();
  patch = vi.fn();
  del = vi.fn();
  upload = vi.fn();
  put = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, post, patch, delete: del, deleteWith: del, upload, put },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('AdminReadingContent behavioral suite (LEGACYJS-0075 W4c)', () => {
  it('supports drag-drop .md/.markdown (MIME-independent dry-run only), rejects .txt, enforces non-blocking warnings vs blocking errors, and supports mini bundle upload', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.includes('identity=drop-passage')) {
        return { items: [contentItem({ id: 'p-drop', slug: 'drop-passage', title: 'Dropped Passage' })], total: 1, limit: 1, offset: 0 };
      }
      if (url.includes('identity=mini-bundle')) {
        return { items: [contentItem({ id: 't-mini', slug: 'mini-bundle', library: 'l3_test', title: 'Mini Bundle Test' })], total: 1, limit: 1, offset: 0 };
      }
      return { items: [], total: 0, limit: 25, offset: 0 };
    });

    upload.mockImplementation(async (url: string) => {
      if (url.includes('/import-bundle?dry_run=true')) {
        return {
          dry_run: true,
          parsed_data: {
            content_type: 'reading_full_test', library: 'l3_test', test_id: 'mini-bundle', title: 'Mini Bundle Test', module: 'academic', time_limit_minutes: 20, passage_count: 1, total_questions: 13,
            passages: [
              { passage_order: 1, slug: 'mini-p1', title: 'Passage One Preview', word_count: null, question_count: 6 },
              { passage_order: 2, slug: 'mini-p2', title: 'Passage Two Preview', word_count: 450, question_count: 7 },
            ],
          },
          bundle_summary: { matched: 13 },
          validation_errors: [],
          warnings: [],
        };
      }
      if (url.includes('/import-bundle?dry_run=false')) {
        return { dry_run: false, action: 'created', committed_id: 't-mini', validation_errors: [], warnings: [] };
      }
      if (url.includes('/import?dry_run=false')) {
        return { dry_run: false, action: 'created', committed_id: 'p-drop', validation_errors: [], warnings: [] };
      }
      return {
        dry_run: true,
        parsed_data: {
          content_type: 'reading_passage', library: 'l2_skill', slug: 'drop-passage', title: 'Dropped Passage',
          word_count: 320, question_count: 5,
          glossary: [{ term: 'photosynthesis', definition: 'quang hợp' }],
          body_markdown: 'Plants convert sunlight into chemical energy.',
        },
        validation_errors: [],
        warnings: ['Non-blocking warning note'],
      };
    });

    const { container } = render(<AdminReadingContent />);
    await screen.findByText('Chưa có nội dung trong nhóm này');
    const dropZone = container.querySelector('.arc-file') as HTMLElement;

    // 1) Dropping .txt rejects before any upload call.
    fireEvent.drop(dropZone, { dataTransfer: { files: [new File(['bad'], 'bad.txt', { type: 'text/plain' })] } });
    expect(await screen.findByText('Chỉ chấp nhận file .md hoặc .markdown.')).toBeTruthy();
    expect(upload).not.toHaveBeenCalled();

    // 2) Dropping .md with empty MIME runs dry_run=true, renders structured glossary + body excerpt before commit, and supports dry_run=false commit + canonical readback.
    fireEvent.drop(dropZone, { dataTransfer: { files: [new File(['# A'], 'sample.md', { type: '' })] } });
    expect(await screen.findByText('Sẵn sàng lưu vào thư viện')).toBeTruthy();
    expect(screen.getByText('photosynthesis')).toBeTruthy();
    expect(screen.getByText(/quang hợp/)).toBeTruthy();
    expect(screen.getByText(/Plants convert sunlight into chemical energy\./)).toBeTruthy();
    expect(container.querySelector('.arc-issues.is-warning')).toBeTruthy();
    expect(screen.getByText('Non-blocking warning note')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Lưu và xác minh' }) as HTMLButtonElement).disabled).toBe(false);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toBe('/admin/reading/content/import?dry_run=true');
    expect((upload.mock.calls[0][1] as FormData).get('file')).toBeInstanceOf(File);
    expect(((upload.mock.calls[0][1] as FormData).get('file') as File).name).toBe('sample.md');

    fireEvent.click(screen.getByRole('button', { name: 'Lưu và xác minh' }));
    expect(await screen.findByText('Đã tạo “Dropped Passage” và xác minh lại từ thư viện.')).toBeTruthy();
    expect(upload.mock.calls[1][0]).toBe('/admin/reading/content/import?dry_run=false');
    expect(((upload.mock.calls[1][1] as FormData).get('file') as File).name).toBe('sample.md');
    expect(get).toHaveBeenCalledWith(expect.stringContaining('identity=drop-passage'));
    expect(container.querySelector('.arc-preview')).toBeNull();

    // 3) Dropping .markdown with octet-stream MIME returning validation_errors blocks commit and hides structured details.
    upload.mockResolvedValueOnce({
      dry_run: true,
      parsed_data: { content_type: 'reading_passage', library: 'l2_skill', title: 'Broken', body_markdown: 'Should not preview', glossary: [{ term: 'hidden_term', definition: 'hidden' }] },
      validation_errors: [{ field: 'slug', message: 'Thiếu slug' }],
      warnings: [],
    });
    fireEvent.drop(dropZone, { dataTransfer: { files: [new File(['# B'], 'bad.markdown', { type: 'application/octet-stream' })] } });
    expect(await screen.findByText('Thiếu slug')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Lưu và xác minh' }) as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector('.arc-preview-details')).toBeNull();
    expect(screen.queryByText('Should not preview')).toBeNull();

    // 4) Bundle two-file dry-run renders multi-passage L3 breakdown before commit, then passes test_file/solution_file FormData and &mini=true on commit + ACK banner.
    const bundleInputs = container.querySelector('.arc-bundle-files')?.querySelectorAll('input[type="file"]') as NodeListOf<HTMLInputElement>;
    const testInput = bundleInputs[0];
    const solInput = bundleInputs[1];
    fireEvent.change(testInput, { target: { files: [new File(['# Test'], 'test.md', { type: 'text/markdown' })] } });
    expect(upload).toHaveBeenCalledTimes(3); // incomplete bundle does not post yet
    expect(await screen.findByText('Đã chọn file đề; hãy chọn thêm File giải (.md hoặc .markdown) để kiểm định bundle.')).toBeTruthy();
    fireEvent.change(solInput, { target: { files: [new File(['# Sol'], 'sol.md', { type: 'text/markdown' })] } });
    expect(await screen.findByText('Sẵn sàng lưu vào thư viện')).toBeTruthy();
    expect(screen.getByText('Passage One Preview')).toBeTruthy();
    expect(screen.getByText('mini-p1')).toBeTruthy();
    expect(screen.getByText('Passage Two Preview')).toBeTruthy();
    expect(screen.getByText('450')).toBeTruthy();
    const firstPreviewRow = screen.getByText('Passage One Preview').closest('tr') as HTMLElement;
    expect(within(firstPreviewRow).getByText('—')).toBeTruthy();
    expect(upload).toHaveBeenCalledWith('/admin/reading/content/import-bundle?dry_run=true', expect.any(FormData));
    const bundleDryFd = upload.mock.calls[3][1] as FormData;
    expect((bundleDryFd.get('test_file') as File).name).toBe('test.md');
    expect((bundleDryFd.get('solution_file') as File).name).toBe('sol.md');

    fireEvent.click(screen.getByLabelText('Đây là Mini test (1 passage)'));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu và xác minh' }));
    expect(await screen.findByText('Đã tạo “Mini Bundle Test” và xác minh lại từ thư viện.')).toBeTruthy();
    const bundleCommitCall = upload.mock.calls.find(([u]) => String(u).startsWith('/admin/reading/content/import-bundle?dry_run=false'));
    expect(bundleCommitCall?.[0]).toBe('/admin/reading/content/import-bundle?dry_run=false&published=true&mini=true');
    expect(((bundleCommitCall?.[1] as FormData).get('test_file') as File).name).toBe('test.md');
    expect(((bundleCommitCall?.[1] as FormData).get('solution_file') as File).name).toBe('sol.md');
    expect(get).toHaveBeenCalledWith(expect.stringContaining('identity=mini-bundle'));
    expect(container.querySelector('.arc-preview')).toBeNull();
  });

  it('recovers library table from empty result to populated result without hidden wrapper state and executes L1/L2 + L3 actions cleanly', async () => {
    const l1 = contentItem({ id: 'id-l1', slug: 'vocab-01', library: 'l1_vocab', title: 'L1 Vocab One' });
    const l2 = contentItem({ id: 'id-l2', slug: 'skill-01', library: 'l2_skill', title: 'L2 Skill One' });
    const l3 = contentItem({ id: 'id-l3', slug: 'AVR-TEST-1', library: 'l3_test', title: '<img src=x onerror=alert(1)>', is_public: true, locked: false, share_active: false });
    let phase: 'empty' | 'populated' | 'after-delete' = 'empty';
    let l3State = { ...l3 };

    get.mockImplementation(async (url: string) => {
      if (url.includes('identity=AVR-TEST-1')) return { items: [l3State], total: 1, limit: 1, offset: 0 };
      if (url.includes('identity=vocab-01')) return phase === 'after-delete' ? { items: [], total: 0, limit: 1, offset: 0 } : { items: [l1], total: 1, limit: 1, offset: 0 };
      if (phase === 'empty') return { items: [], total: 0, limit: 25, offset: 0 };
      if (phase === 'populated') return { items: [l1, l2, l3State], total: 3, limit: 25, offset: 0 };
      return { items: [l2, l3State], total: 2, limit: 25, offset: 0 };
    });

    patch.mockImplementation(async () => { l3State = { ...l3State, is_public: false }; return { test_id: 'AVR-TEST-1', is_public: false }; });
    post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url.endsWith('/lock')) { l3State = { ...l3State, locked: true }; return { test_id: 'AVR-TEST-1', locked: true, password: 'NEW-PASS-99' }; }
      if (body.revoke) { l3State = { ...l3State, share_active: false, share_expires_at: null }; return { test_id: 'AVR-TEST-1', share: null }; }
      l3State = { ...l3State, share_active: true, share_expires_at: '2026-12-10T00:00:00Z' };
      return { test_id: 'AVR-TEST-1', share: { token: 'tok 1+2', expires_at: '2026-12-10T00:00:00Z' } };
    });
    del.mockImplementation(async (url: string) => {
      if (url.includes('/passages/')) { phase = 'after-delete'; return { action: 'deleted', slug: 'vocab-01' }; }
      l3State = { ...l3State, status: 'archived' };
      return { action: 'archived', test_id: 'AVR-TEST-1', attempts_preserved: 7 };
    });

    const { container } = render(<AdminReadingContent />);
    expect(await screen.findByText('Chưa có nội dung trong nhóm này')).toBeTruthy();
    expect(container.querySelector('.arc-table-wrap')).toBeNull();

    // Empty -> populated recovery on refresh
    phase = 'populated';
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByRole('region', { name: 'Bảng nội dung Reading' })).toBeTruthy();

    // Escaped title & L1/L2 links vs L3 preview link + shared admin primitives
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(container.querySelector('.adm-status-pill')).toBeTruthy();
    expect(container.querySelector('.arc-actions')).toBeTruthy();
    const rows = within(container.querySelector('tbody') as HTMLElement).getAllByRole('row');
    expect(within(rows[0]).getByRole('link', { name: 'Xem bài' }).getAttribute('href')).toBe('/reading/vocab/vocab-01');
    expect(within(rows[1]).getByRole('link', { name: 'Xem bài' }).getAttribute('href')).toBe('/reading/skill/skill-01');
    expect(within(rows[2]).getByRole('link', { name: 'Xem trước' }).getAttribute('href')).toBe('/admin/reading/preview?test_id=AVR-TEST-1&from=reading-content');

    // L1 & L3 Edit trigger re-import info (slug vs test_id + L3 keeps diagram images) without PUT
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Sửa' }));
    expect(await screen.findByText(/import lại file cùng slug/i)).toBeTruthy();
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'Sửa' }));
    expect(await screen.findByText(/import lại file cùng test_id.*giữ nguyên ảnh sơ đồ đã tải/i)).toBeTruthy();
    expect(put).not.toHaveBeenCalled();

    // L3 visibility toggle preserves mock/class warning copy
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'Ẩn khỏi web' }));
    const visDialog = screen.getByRole('dialog');
    expect(within(visDialog).getByText(/mock test hoặc lớp học không thay đổi/i)).toBeTruthy();
    fireEvent.click(within(visDialog).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText('Đã ẩn đề khỏi kho tự luyện.')).toBeTruthy();

    // L3 lock reveals returned password + old-password-invalid note
    const rowsAfterVis = within(container.querySelector('tbody') as HTMLElement).getAllByRole('row');
    fireEvent.click(within(rowsAfterVis[2]).getByRole('button', { name: 'Khóa' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText(/NEW-PASS-99.*mật khẩu cũ đã hết hiệu lực/i)).toBeTruthy();

    // L3 share generates /core-player/launch URL then revokes cleanly
    fireEvent.click(within(within(container.querySelector('tbody') as HTMLElement).getAllByRole('row')[2]).getByRole('button', { name: 'Chia sẻ' }));
    const shareDialog = screen.getByRole('dialog');
    expect(within(shareDialog).getByText(/Tạo lại link sẽ vô hiệu hóa token cũ ngay lập tức/)).toBeTruthy();
    fireEvent.click(within(shareDialog).getByRole('button', { name: 'Tạo link' }));
    const urlInput = await within(shareDialog).findByRole('textbox', { name: 'Sao chép link mới ngay' }) as HTMLInputElement;
    expect(urlInput.value).toContain('/core-player/launch?surface=reading_exam&share=tok%201%2B2');
    fireEvent.click(within(shareDialog).getByRole('button', { name: 'Hủy link' }));
    expect(await screen.findByText(/Đã hủy liên kết/)).toBeTruthy();

    // L1 physical delete vs L3 archive delete preserving attempts
    fireEvent.click(within(within(container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }));
    expect(within(screen.getByRole('dialog')).getByText(/phục hồi bằng re-import/i)).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText('Đã xóa nội dung khỏi thư viện.')).toBeTruthy();

    fireEvent.click(within(within(container.querySelector('tbody') as HTMLElement).getAllByRole('row')[1]).getByRole('button', { name: 'Xóa' }));
    expect(within(screen.getByRole('dialog')).getByText(/giữ nguyên đề, câu hỏi và mọi lượt làm bài/i)).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText(/Đã archive; giữ nguyên 7 lượt làm bài/)).toBeTruthy();
  });

  it('surfaces 401/403/404/409 delete errors cleanly via real api.js transport and removes stale row on 404 refetch', async () => {
    const l2 = contentItem({ id: 'id-l2', slug: 'skill-err', library: 'l2_skill', title: 'Skill Item' });
    const l3 = contentItem({ id: 'id-l3', slug: 'test-conflict', library: 'l3_test', title: 'L3 Conflict Test' });
    let phase: 'initial' | 'after-404' = 'initial';
    get.mockImplementation(async () => (
      phase === 'initial'
        ? { items: [l2, l3], total: 2, limit: 25, offset: 0 }
        : { items: [l3], total: 1, limit: 25, offset: 0 }
    ));
    del
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
      .mockRejectedValueOnce(Object.assign(new Error('Conflict L2'), { status: 409 }))
      .mockRejectedValueOnce(Object.assign(new Error('Conflict L3'), { status: 409 }))
      .mockImplementationOnce(async () => {
        phase = 'after-404';
        throw Object.assign(new Error('Not Found'), { status: 404 });
      });

    const { container } = render(<AdminReadingContent />);
    await screen.findByText('Skill Item');

    for (const expectedText of [
      /Không có quyền xóa \(cần đăng nhập admin\)\./,
      /thuộc một L3 Full Test/,
    ]) {
      const l2Btn = within(within(container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' });
      fireEvent.click(l2Btn);
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      expect(await screen.findByText(expectedText)).toBeTruthy();
    }

    const l3Btn = within(within(container.querySelector('tbody') as HTMLElement).getAllByRole('row')[1]).getByRole('button', { name: 'Xóa' });
    fireEvent.click(l3Btn);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText(/Không thể xóa đề “L3 Conflict Test” vì xung đột dữ liệu/)).toBeTruthy();

    const getCallsBefore404 = get.mock.calls.length;
    const l2For404 = within(within(container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' });
    fireEvent.click(l2For404);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText(/Bài skill-err không tìm thấy/)).toBeTruthy();
    expect(get.mock.calls.length).toBeGreaterThan(getCallsBefore404);
    expect(screen.queryByText('Skill Item')).toBeNull();

    // Real api.js transport on deleteWith(..., { rejectUnauthorized: true }) preserves
    // default 401 session-expired and 403 mfa_required redirects while throwing typed 401/403.
    cleanup();
    vi.resetModules();
    Reflect.deleteProperty(window, 'api');
    Reflect.deleteProperty(window, 'getSupabase');
    Reflect.deleteProperty(window, 'initSupabase');
    const realWindow = window;
    const nav = { hrefs: [] as string[], replaced: [] as string[] };
    const fakeLocation = {
      get pathname() { return realWindow.location.pathname; },
      get search() { return realWindow.location.search; },
      get hash() { return realWindow.location.hash; },
      get origin() { return realWindow.location.origin; },
      replace(value: string) { nav.replaced.push(value); },
      set href(value: string) { nav.hrefs.push(value); },
    };
    vi.stubGlobal('window', new Proxy(realWindow, {
      get: (target, key) => (key === 'location' ? fakeLocation : Reflect.get(target, key, target)),
      set: (target, key, value) => Reflect.set(target, key, value, target),
    }));
    (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
    await import('@/public/js/api.js');
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      writable: true,
      value: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'tok-adm' } } }) } }),
    });
    let deleteCall = 0;
    const expiredEvents: Event[] = [];
    let claimExpired = false;
    const onExpired = (event: Event) => {
      expiredEvents.push(event);
      if (claimExpired) event.preventDefault();
    };
    window.addEventListener('aver:session-expired', onExpired);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE' && url.includes('/tests/test-conflict')) {
        deleteCall += 1;
        if (deleteCall === 1 || deleteCall === 2) {
          return new Response(JSON.stringify({ detail: 'Unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
        }
        return new Response(
          JSON.stringify({ detail: { code: 'mfa_required', message: 'Cần xác thực MFA' } }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ items: [l3], total: 1, limit: 25, offset: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const realView = render(<AdminReadingContent />);
      await screen.findByText('L3 Conflict Test');

      // 1) Unclaimed 401 announces aver:session-expired, bounces to /login, and still surfaces typed 401.
      fireEvent.click(within(within(realView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      expect(await screen.findByText('Không có quyền xóa (cần đăng nhập admin).')).toBeTruthy();
      expect(expiredEvents).toHaveLength(1);
      expect(nav.hrefs).toEqual(['/login']);

      // 2) Claimed 401 suppresses /login bounce while still throwing typed 401 cleanly.
      claimExpired = true;
      fireEvent.click(within(within(realView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      await waitFor(() => expect(expiredEvents).toHaveLength(2));
      expect(nav.hrefs).toEqual(['/login']);
      expect(await screen.findByText('Không có quyền xóa (cần đăng nhập admin).')).toBeTruthy();

      // 3) 403 mfa_required ignores noRedirect suppression when rejectUnauthorized is true and redirects to /admin/mfa.
      fireEvent.click(within(within(realView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      await waitFor(() => expect(nav.replaced.some((target) => target.startsWith('/admin/mfa?next='))).toBe(true));

      // 4) File inputs clear `.value` so re-selecting original valid file works after invalid replacement (single + bundle), and post-ACK delete readback 403 keeps ACK banner without misreporting 403 refusal.
      cleanup();
      const upload = vi.fn().mockResolvedValue({
        dry_run: true,
        parsed_data: { content_type: 'reading_passage', library: 'l2_skill', slug: 'p1', title: 'Valid Preview' },
        validation_errors: [],
        warnings: [],
      });
      const getMock = vi.fn(async (url: string) => {
        if (url.includes('identity=')) {
          throw Object.assign(new Error('Forbidden'), { status: 403 });
        }
        return { items: [l3], total: 1, limit: 25, offset: 0 };
      });
      const deleteWith = vi.fn().mockResolvedValue({
        action: 'archived',
        test_id: 'test-conflict',
        attempts_preserved: 2,
      });
      Object.defineProperty(window, 'api', {
        configurable: true,
        writable: true,
        value: {
          get: getMock,
          upload,
          deleteWith,
        },
      });
      const previewView = render(<AdminReadingContent />);
      await screen.findByText('L3 Conflict Test');
      const fileInput = previewView.container.querySelector('.arc-file input[type="file"]') as HTMLInputElement;
      const singleClearSpy = vi.spyOn(fileInput, 'value', 'set');
      const validMd = new File(['# Sample'], 'sample.md', { type: 'text/markdown' });
      fireEvent.change(fileInput, { target: { files: [validMd] } });
      expect(await screen.findByRole('heading', { name: 'Sẵn sàng lưu vào thư viện' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Lưu và xác minh' })).toBeTruthy();
      expect(singleClearSpy).toHaveBeenCalledWith('');
      expect(upload).toHaveBeenCalledTimes(1);

      const badTxt = new File(['plain'], 'notes.txt', { type: 'text/plain' });
      fireEvent.change(fileInput, { target: { files: [badTxt] } });
      expect(await screen.findByText('Chỉ chấp nhận file .md hoặc .markdown.')).toBeTruthy();
      expect(screen.queryByRole('heading', { name: 'Sẵn sàng lưu vào thư viện' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Lưu và xác minh' })).toBeNull();
      expect(upload).toHaveBeenCalledTimes(1);

      // Re-selecting the same valid file triggers a fresh dry-run and restores Save.
      fireEvent.change(fileInput, { target: { files: [validMd] } });
      expect(await screen.findByRole('heading', { name: 'Sẵn sàng lưu vào thư viện' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Lưu và xác minh' })).toBeTruthy();
      expect(upload).toHaveBeenCalledTimes(2);

      // Bundle dry-run: invalid replacement clears testFile/solutionFile/preview + resets input values; re-selection works.
      const bundleInputs = Array.from(previewView.container.querySelectorAll('.arc-bundle-files input[type="file"]')) as HTMLInputElement[];
      const bundleTestClearSpy = vi.spyOn(bundleInputs[0], 'value', 'set');
      const bundleSolClearSpy = vi.spyOn(bundleInputs[1], 'value', 'set');
      const validTest = new File(['# Test'], 'test.md', { type: 'text/markdown' });
      const validSol = new File(['# Solution'], 'sol.md', { type: 'text/markdown' });
      fireEvent.change(bundleInputs[0], { target: { files: [validTest] } });
      fireEvent.change(bundleInputs[1], { target: { files: [validSol] } });
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
      expect(bundleTestClearSpy).toHaveBeenCalledWith('');
      expect(bundleSolClearSpy).toHaveBeenCalledWith('');

      fireEvent.change(bundleInputs[0], { target: { files: [badTxt] } });
      expect(await screen.findByText('Cả file đề và file giải phải là .md hoặc .markdown.')).toBeTruthy();
      expect(screen.queryByRole('heading', { name: 'Sẵn sàng lưu vào thư viện' })).toBeNull();
      expect(screen.queryByText('test.md')).toBeNull();
      expect(screen.queryByText('sol.md')).toBeNull();

      fireEvent.change(bundleInputs[0], { target: { files: [validTest] } });
      fireEvent.change(bundleInputs[1], { target: { files: [validSol] } });
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(4));
      expect(await screen.findByRole('button', { name: 'Lưu và xác minh' })).toBeTruthy();

      // Post-ACK DELETE readback 403 closes dialog, reports ACK + readback warning (never "Không có quyền xóa"), and disables row actions until refresh succeeds.
      fireEvent.click(within(within(previewView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      expect(await screen.findByText(/Đã nhận ACK archive “L3 Conflict Test”, nhưng chưa đọc lại được trạng thái canonical/)).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByText('Không có quyền xóa (cần đăng nhập admin).')).toBeNull();
      const unverifiedRowAfter403 = within(previewView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0];
      for (const btnName of ['Ẩn khỏi web', 'Khóa', 'Chia sẻ', 'Sửa', 'Xóa']) {
        expect((within(unverifiedRowAfter403).getByRole('button', { name: btnName }) as HTMLButtonElement).disabled).toBe(true);
      }
      getMock.mockResolvedValueOnce({ items: [{ ...l3, status: 'archived' }], total: 1, limit: 25, offset: 0 });
      fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
      await waitFor(() => expect((within(within(previewView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }) as HTMLButtonElement).disabled).toBe(false));

      // Post-ACK DELETE with valid archived canonical readback + 503 list GET closes dialog, surfaces partial-refresh info banner (not green success), and disables row actions until refresh succeeds.
      cleanup();
      let listFails = false;
      const l3Partial = { ...l3, status: 'published' };
      const getPartial = vi.fn(async (url: string) => {
        if (url.includes('identity=')) return { items: [{ ...l3Partial, status: 'archived' }], total: 1, limit: 1, offset: 0 };
        if (listFails) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
        return { items: [l3Partial], total: 1, limit: 25, offset: 0 };
      });
      Object.defineProperty(window, 'api', {
        configurable: true,
        writable: true,
        value: { get: getPartial, upload, deleteWith },
      });
      const partialView = render(<AdminReadingContent />);
      await screen.findByText('L3 Conflict Test');
      listFails = true;
      fireEvent.click(within(within(partialView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      expect(await screen.findByText(/Đã nhận ACK archive “L3 Conflict Test” và xác nhận canonical, nhưng chưa tải lại được danh sách thư viện/)).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByText(/Đã archive; giữ nguyên/)).toBeNull();
      expect(partialView.container.querySelector('.arc-banner.is-success')).toBeNull();
      const unverifiedRowAfter503 = within(partialView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0];
      for (const btnName of ['Ẩn khỏi web', 'Khóa', 'Chia sẻ', 'Sửa', 'Xóa']) {
        expect((within(unverifiedRowAfter503).getByRole('button', { name: btnName }) as HTMLButtonElement).disabled).toBe(true);
      }

      // M2: Switching tabs while post-DELETE canonical readback is deferred must keep active tab rows intact without stale load clobbering.
      cleanup();
      mocks.params = new URLSearchParams();
      let resolveIdentity!: (value: unknown) => void;
      const getTabSwitch = vi.fn(async (url: string) => {
        if (url.includes('identity=tab-l2')) {
          return new Promise((resolve) => { resolveIdentity = resolve; });
        }
        if (url.includes('library=l3_test')) {
          return { items: [l3], total: 1, limit: 25, offset: 0 };
        }
        return { items: [contentItem({ id: 'tab-l2-id', slug: 'tab-l2', library: 'l2_skill', title: 'Tab L2 Row' })], total: 1, limit: 25, offset: 0 };
      });
      const deleteTabSwitch = vi.fn().mockResolvedValue({ action: 'deleted', slug: 'tab-l2' });
      Object.defineProperty(window, 'api', {
        configurable: true,
        writable: true,
        value: { get: getTabSwitch, deleteWith: deleteTabSwitch },
      });
      const tabView = render(<AdminReadingContent />);
      await screen.findByText('Tab L2 Row');
      fireEvent.click(within(within(tabView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(typeof resolveIdentity).toBe('function'));

      // User switches tab to L3 Test while identity GET is still deferred.
      fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
      mocks.params = new URLSearchParams('library=l3_test');
      tabView.rerender(<AdminReadingContent />);
      expect(await screen.findByText('L3 Conflict Test')).toBeTruthy();

      // Now deferred identity GET resolves: must not reload old tab or wipe active L3 Test rows.
      const listCallsBeforeResolve = getTabSwitch.mock.calls.filter(([u]) => !String(u).includes('identity=')).length;
      await act(async () => {
        resolveIdentity({ items: [], total: 0, limit: 1, offset: 0 });
        for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
      });
      const listCallsAfterResolve = getTabSwitch.mock.calls.filter(([u]) => !String(u).includes('identity=')).length;
      expect(listCallsAfterResolve).toBe(listCallsBeforeResolve);
      expect(screen.getByText('L3 Conflict Test')).toBeTruthy();
      expect(screen.queryByText('Tab L2 Row')).toBeNull();

      // Repo Guard: loading another tab or page must not unlock a pending row until a readback returns that row matching the expected mutation.
      cleanup();
      mocks.params = new URLSearchParams('library=l3_test');
      let returnLockedAfterRefresh = false;
      const getTabPending = vi.fn(async (url: string) => {
        if (url.includes('identity=')) {
          throw Object.assign(new Error('Service Unavailable'), { status: 503 });
        }
        if (url.includes('library=l1_vocab')) {
          return { items: [contentItem({ id: 'v1', slug: 'vocab-1', library: 'l1_vocab', title: 'Vocab Row' })], total: 1, limit: 25, offset: 0 };
        }
        if (url.includes('offset=25')) {
          return { items: [], total: 26, limit: 25, offset: 25 };
        }
        return {
          items: [{ ...l3, status: returnLockedAfterRefresh ? 'archived' : 'published', locked: returnLockedAfterRefresh }],
          total: 26,
          limit: 25,
          offset: 0,
        };
      });
      const postLock = vi.fn().mockResolvedValue({ test_id: l3.slug, locked: true, password: 'NEW-PASS' });
      Object.defineProperty(window, 'api', {
        configurable: true,
        writable: true,
        value: { get: getTabPending, post: postLock, deleteWith: vi.fn().mockResolvedValue({ action: 'archived', test_id: l3.slug, attempts_preserved: 1 }) },
      });
      const pendingView = render(<AdminReadingContent />);
      await screen.findByText('L3 Conflict Test');

      // Lock ACK + 503 canonical readback keeps issued password visible and disables row actions (cannot re-click Lock and overwrite password).
      fireEvent.click(within(within(pendingView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Khóa' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      expect(await screen.findByText(/Mật khẩu mới: NEW-PASS.*chưa đọc lại được trạng thái canonical/)).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      const lockedPendingRow = within(pendingView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0];
      for (const btnName of ['Ẩn khỏi web', 'Khóa', 'Chia sẻ', 'Sửa', 'Xóa']) {
        expect((within(lockedPendingRow).getByRole('button', { name: btnName }) as HTMLButtonElement).disabled).toBe(true);
      }

      // Loading L1 Vocab tab and then page 2 on L3 Test must NOT clear the pending row; stale locked:false L3 page 1 also keeps it disabled.
      fireEvent.click(screen.getByRole('tab', { name: 'L1 Vocab' }));
      mocks.params = new URLSearchParams('library=l1_vocab');
      pendingView.rerender(<AdminReadingContent />);
      await screen.findByText('Vocab Row');

      fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
      mocks.params = new URLSearchParams('library=l3_test&page=2');
      pendingView.rerender(<AdminReadingContent />);
      await waitFor(() => expect(getTabPending).toHaveBeenCalledWith('/admin/reading/content?limit=25&offset=25&library=l3_test'));

      mocks.params = new URLSearchParams('library=l3_test');
      pendingView.rerender(<AdminReadingContent />);
      await screen.findByText('L3 Conflict Test');
      const staleRowAfterSwitchBack = within(pendingView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0];
      expect((within(staleRowAfterSwitchBack).getByRole('button', { name: 'Khóa' }) as HTMLButtonElement).disabled).toBe(true);

      // Once canonical state is reflected in the L3 refresh, the pending lock clears and shows "Mở khóa".
      returnLockedAfterRefresh = true;
      fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
      await waitFor(() => expect((within(within(pendingView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Mở khóa' }) as HTMLButtonElement).disabled).toBe(false));

      // L1 physical delete ACK + 503 canonical readback stays pending across L3 tab loads until matching L1 list confirms deletion.
      let vocabDeletedInList = false;
      const vocabRow = contentItem({ id: 'v1', slug: 'vocab-1', library: 'l1_vocab', title: 'Vocab Row' });
      const getVocabPending = vi.fn(async (url: string) => {
        if (url.includes('identity=')) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
        if (url.includes('library=l3_test')) return { items: [l3], total: 1, limit: 25, offset: 0 };
        return vocabDeletedInList ? { items: [], total: 0, limit: 25, offset: 0 } : { items: [vocabRow], total: 1, limit: 25, offset: 0 };
      });
      Object.defineProperty(window, 'api', {
        configurable: true,
        writable: true,
        value: { get: getVocabPending, deleteWith: vi.fn().mockResolvedValue({ action: 'deleted', slug: 'vocab-1' }) },
      });
      fireEvent.click(screen.getByRole('tab', { name: 'L1 Vocab' }));
      mocks.params = new URLSearchParams('library=l1_vocab');
      pendingView.rerender(<AdminReadingContent />);
      await screen.findByText('Vocab Row');
      fireEvent.click(within(within(pendingView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
      expect(await screen.findByText(/Đã nhận ACK xóa “Vocab Row”/)).toBeTruthy();
      expect((within(within(pendingView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }) as HTMLButtonElement).disabled).toBe(true);

      fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
      mocks.params = new URLSearchParams('library=l3_test');
      pendingView.rerender(<AdminReadingContent />);
      await screen.findByText('L3 Conflict Test');

      mocks.params = new URLSearchParams('library=l1_vocab');
      pendingView.rerender(<AdminReadingContent />);
      await screen.findByText('Vocab Row');
      expect((within(within(pendingView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Xóa' }) as HTMLButtonElement).disabled).toBe(true);

      vocabDeletedInList = true;
      fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
      await screen.findByText('Chưa có nội dung trong nhóm này');

      // Repo Guard: share rotate -> displayed shareUrl -> revoke ACK + canonical 503 clears displayed link/modal and holds row pending until Làm mới returns share_active=false.
      cleanup();
      mocks.params = new URLSearchParams('library=l3_test');
      let shareRevokedInList = false;
      let canonicalReadFails = false;
      const sharedL3 = { ...l3, share_active: true, share_expires_at: '2026-08-20T00:00:00Z' };
      const getSharePending = vi.fn(async (url: string) => {
        if (url.includes('identity=')) {
          if (canonicalReadFails) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
          return {
            items: [{ ...sharedL3, share_expires_at: '2026-08-21T00:00:00Z' }],
            total: 1,
            limit: 1,
            offset: 0,
          };
        }
        return {
          items: [{ ...sharedL3, share_active: !shareRevokedInList, share_expires_at: shareRevokedInList ? null : '2026-08-21T00:00:00Z' }],
          total: 1,
          limit: 25,
          offset: 0,
        };
      });
      const postShare = vi.fn(async (_url: string, body: { revoke?: boolean }) => (
        body?.revoke
          ? { test_id: l3.slug, share: null }
          : { test_id: l3.slug, share: { token: 'token-before-revoke', expires_at: '2026-08-21T00:00:00Z' } }
      ));
      Object.defineProperty(window, 'api', {
        configurable: true,
        writable: true,
        value: { get: getSharePending, post: postShare },
      });
      const revokeView = render(<AdminReadingContent />);
      await screen.findByText('L3 Conflict Test');
      fireEvent.click(within(within(revokeView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Chia sẻ' }));
      const shareDialog = await screen.findByRole('dialog');
      fireEvent.click(within(shareDialog).getByRole('button', { name: 'Tạo lại link' }));
      await waitFor(() => expect((within(shareDialog).getByRole('textbox', { name: 'Sao chép link mới ngay' }) as HTMLInputElement).value).toContain('token-before-revoke'));
      canonicalReadFails = true;
      fireEvent.click(within(shareDialog).getByRole('button', { name: 'Hủy link' }));
      expect(await screen.findByText(/Đã nhận ACK hủy liên kết “L3 Conflict Test”/)).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByDisplayValue(/token-before-revoke/)).toBeNull();
      expect((within(within(revokeView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Chia sẻ' }) as HTMLButtonElement).disabled).toBe(true);

      // Stale list GET with share_active=true keeps row pending & Chia sẻ disabled.
      fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
      await waitFor(() => expect(getSharePending.mock.calls.filter(([u]) => !String(u).includes('identity=')).length).toBeGreaterThanOrEqual(3));
      expect((within(within(revokeView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Chia sẻ' }) as HTMLButtonElement).disabled).toBe(true);

      // Matching refresh (share_active=false) clears pending state and unlocks Chia sẻ.
      shareRevokedInList = true;
      fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
      await waitFor(() => expect((within(within(revokeView.container.querySelector('tbody') as HTMLElement).getAllByRole('row')[0]).getByRole('button', { name: 'Chia sẻ' }) as HTMLButtonElement).disabled).toBe(false));
    } finally {
      window.removeEventListener('aver:session-expired', onExpired);
      vi.unstubAllGlobals();
      delete (window as any).__AVER_RUNTIME_CONFIG__;
      Reflect.deleteProperty(window, 'getSupabase');
      Reflect.deleteProperty(window, 'initSupabase');
    }
  });
});

describe('AdminReadingPreview behavioral suite (LEGACYJS-0075 W4c)', () => {
  it('renders error retry, diagram upload/delete canonical readback, 403 upload alert, follower shared note, and IMG-PROMPT clipboard copy', async () => {
    mocks.params = new URLSearchParams('test_id=AVR-DIAG');
    Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (s: string) => s });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    let imgPath: string | null = null;
    const makePreviewPayload = () => ({
      id: 't1',
      test_id: 'AVR-DIAG',
      title: 'Diagram Test',
      passage_count: 1,
      total_questions: 2,
      passages: [{
        id: 'p1',
        passage_order: 1,
        title: 'Passage 1',
        body_markdown: 'Passage body',
        img_prompts: [{ id: 'img-1', type: 'diagram', qrange: '1-2', prompt: 'Draw water turbine' }],
      }],
      questions: [
        {
          id: 'q-1', q_num: 1, passage_id: 'p1', question_type: 'diagram_label_completion', prompt: 'Turbine inlet',
          answer: { answer: 'valve' }, explanation: 'See diagram',
          payload: { template: imgPath ? { image_storage_path: imgPath } : {} },
        },
        {
          id: 'q-2', q_num: 2, passage_id: 'p1', question_type: 'diagram_label_completion', prompt: 'Turbine outlet',
          answer: { answer: 'pipe' }, explanation: null,
          payload: { template: {} },
        },
      ],
    });

    get.mockRejectedValueOnce(new Error('backend offline')).mockImplementation(async () => makePreviewPayload());
    upload.mockImplementation(async () => { imgPath = 'diagrams/q-1.png'; return { image_storage_path: 'diagrams/q-1.png', question_id: 'q-1' }; });
    del.mockImplementation(async () => { imgPath = null; return { deleted: true, question_id: 'q-1' }; });

    const { container } = render(<AdminReadingPreview />);
    expect(await screen.findByText(/backend offline/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));

    expect(await screen.findByText('Turbine inlet')).toBeTruthy();
    expect(screen.getByText('Dùng chung ảnh sơ đồ với Q1; quản lý ảnh ở câu đầu block.')).toBeTruthy();
    expect(container.querySelector('.arp-imgprompt')).toBeTruthy();
    expect(screen.getByText('Draw water turbine')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Copy prompt' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Draw water turbine'));

    const fileInput = screen.getByLabelText('Tải ảnh sơ đồ cho câu 1') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File([new Uint8Array(150)], 'diag.png', { type: 'image/png' })] } });
    expect(await screen.findByText('Đã cập nhật ảnh Q1')).toBeTruthy();
    expect(upload).toHaveBeenCalledWith('/admin/reading/questions/q-1/upload-diagram-image', expect.any(FormData));

    fireEvent.click(screen.getByRole('button', { name: 'Xóa ảnh' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xóa ảnh' }));
    expect(await screen.findByText('Đã xóa ảnh Q1')).toBeTruthy();
    expect(del).toHaveBeenCalledWith('/admin/reading/questions/q-1/diagram-image');

    // Definitive 401/403/404/409 errors on upload/delete surface role="alert" without re-submitting or wiping snapshot.
    upload.mockRejectedValueOnce(Object.assign(new Error('Admin forbidden'), { status: 403 }));
    fireEvent.change(fileInput, { target: { files: [new File([new Uint8Array(150)], 'diag2.png', { type: 'image/png' })] } });
    const uploadAlert = await screen.findByRole('alert');
    expect(uploadAlert.textContent).toContain('Upload bị từ chối');
    expect(uploadAlert.textContent).toContain('Admin forbidden');
  });

  it('surfaces 404 preview read failure cleanly', async () => {
    mocks.params = new URLSearchParams('test_id=AVR-MISSING');
    get.mockRejectedValueOnce(Object.assign(new Error('404 Không tìm thấy đề'), { status: 404 }));
    render(<AdminReadingPreview />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được đề');
    expect(alert.textContent).toContain('404 Không tìm thấy đề');
  });
});

describe('AdminReadingAttempts behavioral suite (LEGACYJS-0075 W4c)', () => {
  it('handles unavailable, partial lower bounds, error clear on reload, XSS safety, and stale sequence suppression', async () => {
    window.history.replaceState(null, '', '/admin/dashboard/reading-attempts');
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let resolve7d!: (v: unknown) => void;
    const p7d = new Promise((r) => { resolve7d = r; });

    get
      .mockRejectedValueOnce(new Error('503 temporary'))
      .mockResolvedValueOnce(emptyAttemptsPayload({
        data_status: 'unavailable',
        ok: false,
        totals: { submitted_all_time: null, submitted_window: null, auth_attempts: null, anon_attempts: null, auth_distinct_users: null, anon_distinct_sources: null, truncated: false },
        band_distribution: [],
        skill_performance: [],
        time_stats: { avg_minutes: null, median_minutes: null, count: 0 },
        per_test: [],
        lookup_failures: ['window_count'],
      }))
      .mockResolvedValueOnce(emptyAttemptsPayload({
        data_status: 'partial',
        totals: { submitted_all_time: 50, submitted_window: 5, auth_attempts: 3, anon_attempts: 2, auth_distinct_users: 2, anon_distinct_sources: 2, truncated: true },
        lookup_failures: ['window_count'],
      }))
      .mockImplementationOnce(async () => p7d)
      .mockResolvedValueOnce(emptyAttemptsPayload({
        window_days: 90,
        per_test: [{ test_id: 'AVR-90', title: '90-Day Snapshot', attempts: 9, auth: 9, anon: 0, avg_band: 7.0 }],
      }));

    const view = render(<AdminReadingAttempts />);
    mocks.replace.mockImplementation((nextUrl: string) => {
      const qIndex = nextUrl.indexOf('?');
      mocks.params = new URLSearchParams(qIndex >= 0 ? nextUrl.slice(qIndex + 1) : '');
      view.rerender(<AdminReadingAttempts />);
    });
    expect(await screen.findByRole('alert')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText(/Dữ liệu lượt làm bài hiện không khả dụng/)).toBeTruthy();
    expect(screen.getByText(/dấu — không có nghĩa là 0/)).toBeTruthy();
    expect(screen.queryByText(/503 temporary/)).toBeNull();

    // Partial lower-bound state + XSS escaping + weakest skills
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByText('Snapshot chưa đầy đủ.')).toBeTruthy();
    expect(screen.getByText('Không kết luận từ dữ liệu thiếu')).toBeTruthy();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();

    // Stale 7d request must not overwrite newer 90d response; assert both ?days= requests, weak skills, & recent auth/anon split
    fireEvent.click(screen.getByRole('button', { name: '7 ngày' }));
    fireEvent.click(screen.getByRole('button', { name: '90 ngày' }));
    expect(await screen.findByText('90-Day Snapshot')).toBeTruthy();
    expect(mocks.replace).toHaveBeenCalledWith('/admin/dashboard/reading-attempts?days=7', { scroll: false });
    expect(mocks.replace).toHaveBeenCalledWith('/admin/dashboard/reading-attempts?days=90', { scroll: false });
    expect(post).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(view.container.querySelectorAll('.ara-sr-table tbody tr').length).toBeGreaterThanOrEqual(1);
    const perTestRegion = screen.getByRole('region', { name: 'Bảng lượt làm theo đề' });
    expect(perTestRegion.tabIndex).toBe(0);
    perTestRegion.focus();
    expect(document.activeElement).toBe(perTestRegion);
    expect(get).toHaveBeenCalledWith('/admin/dashboard/reading-attempts?days=7');
    expect(get).toHaveBeenCalledWith('/admin/dashboard/reading-attempts?days=90');
    const weakItems = Array.from(view.container.querySelectorAll('.ara-skills li.is-weak'));
    expect(weakItems).toHaveLength(2);
    expect(weakItems[0].textContent).toContain('20%');
    expect(weakItems[1].textContent).toContain('40%');
    expect(view.container.querySelector('.ara-pill.is-auth')?.textContent).toBe('an@aver.test');
    expect(view.container.querySelector('.ara-pill.is-anon')?.textContent).toBe('Ẩn danh');
    expect(screen.queryByText('anon-src-leak')).toBeNull();

    await act(async () => {
      resolve7d(emptyAttemptsPayload({
        window_days: 7,
        per_test: [{ test_id: 'AVR-7', title: 'Stale 7-Day Snapshot', attempts: 1, auth: 1, anon: 0, avg_band: 5.0 }],
      }));
      await Promise.resolve();
    });
    expect(screen.queryByText('Stale 7-Day Snapshot')).toBeNull();
    expect(screen.getByText('90-Day Snapshot')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Phân bố band' })).toBeTruthy();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('keeps band chart accessible name in partial mode and rejects ambiguous lock/share/revoke states and stale 200 list payloads', async () => {
    // 1) Model fail-closed on missing locked/share_active booleans and non-null share revoke ACK.
    const partialList = normalizeReadingContentList({
      items: [{ id: 'l3-x', slug: 'AVR-X', library: 'l3_test', title: 'X', status: 'published', is_public: true }],
      limit: 25,
      offset: 0,
      total: 1,
    }, { limit: 25, offset: 0 });
    expect(partialList?.rows[0].locked).toBeNull();
    expect(partialList?.rows[0].shareActive).toBeNull();
    expect(normalizeShareAck({ test_id: 'AVR-X', revoked: true }, 'AVR-X', true)).toBeNull();
    expect(normalizeShareAck({ test_id: 'AVR-X', share: null }, 'AVR-X', true)).toEqual({ revoked: true });

    // 2) Cross-view markRowPending during delayed identity GET + stale 200 list GET never emits false success banner + active tab click never wedges loading.
    const row = contentItem({ id: 'l3-sync', slug: 'AVR-SYNC', library: 'l3_test', title: 'Sync Test', is_public: true, locked: false, share_active: false });
    let listHidden = false;
    let resolveDelayedCanonical!: (val: unknown) => void;
    let resolveRefresh!: (val: unknown) => void;
    let holdRefresh = false;

    const getFn = vi.fn((url: string) => {
      if (url.includes('identity=')) {
        return new Promise((resolve) => { resolveDelayedCanonical = resolve; });
      }
      if (holdRefresh) {
        return new Promise((resolve) => { resolveRefresh = resolve; });
      }
      return Promise.resolve({
        items: [{ ...row, is_public: !listHidden }],
        total: 1,
        limit: 25,
        offset: 0,
      });
    });
    const patchFn = vi.fn().mockResolvedValue({ test_id: row.slug, is_public: false });
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { get: getFn, patch: patchFn },
    });

    const view = render(<AdminReadingContent />);
    await screen.findByText('Sync Test');

    // Start hide mutation; switch to L3 Test BEFORE identity GET resolves -> target tab must still keep row disabled.
    fireEvent.click(screen.getByRole('button', { name: 'Ẩn khỏi web' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(patchFn).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
    mocks.params = new URLSearchParams('library=l3_test');
    view.rerender(<AdminReadingContent />);
    await screen.findByText('Sync Test');

    await act(async () => {
      resolveDelayedCanonical({ items: [{ ...row, is_public: false }], total: 1, limit: 1, offset: 0 });
      await Promise.resolve();
    });
    expect(await screen.findByText(/bạn đã chuyển bộ lọc nên bảng hiện tại chưa đồng bộ/)).toBeTruthy();
    expect(screen.queryByText('Đã ẩn đề khỏi kho tự luyện.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Ẩn khỏi web' }) as HTMLButtonElement).disabled).toBe(true);

    // Matching refresh unlocks the row.
    listHidden = true;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Mở công khai' }) as HTMLButtonElement).disabled).toBe(false));

    // Stale 200 list GET after immediate identity 200 must keep row pending and emit info banner, NOT false success.
    getFn.mockImplementation((url: string) => {
      if (url.includes('identity=')) {
        return Promise.resolve({ items: [{ ...row, is_public: true }], total: 1, limit: 1, offset: 0 });
      }
      if (holdRefresh) {
        return new Promise((resolve) => { resolveRefresh = resolve; });
      }
      return Promise.resolve({ items: [{ ...row, is_public: false }], total: 1, limit: 25, offset: 0 });
    });
    patchFn.mockResolvedValueOnce({ test_id: row.slug, is_public: true });
    fireEvent.click(screen.getByRole('button', { name: 'Mở công khai' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText(/danh sách trả về vẫn là bản cũ/)).toBeTruthy();
    expect(screen.queryByText('Đã mở đề công khai trên web.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Mở công khai' }) as HTMLButtonElement).disabled).toBe(true);

    // Active tab click at page 1 during in-flight Làm mới must not wedge loading state.
    holdRefresh = true;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(screen.getByRole('button', { name: 'Đang tải…' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
    await act(async () => {
      holdRefresh = false;
      resolveRefresh({ items: [{ ...row, is_public: true }], total: 1, limit: 25, offset: 0 });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Làm mới' })).toBeTruthy());

    // 3) AdminReadingAttempts partial band chart accessible name.
    cleanup();
    getFn.mockResolvedValueOnce(emptyAttemptsPayload({
      data_status: 'partial',
      totals: { submitted_all_time: 12, submitted_window: 5, auth_attempts: 3, anon_attempts: 2, auth_distinct_users: 2, anon_distinct_sources: 2, truncated: true },
    }));
    render(<AdminReadingAttempts />);
    expect(await screen.findByRole('region', { name: 'Phân bố band, dữ liệu chưa đầy đủ' })).toBeTruthy();
  });

  it('Round 3 behavioral guards: delayed DELETE 404 across tabs, page-2 L3 promotion without false stale warning, and share modal lock on stale list GET', async () => {
    // A) Delayed DELETE 404 + tab switch still marks row pending in target tab.
    const rowDel = contentItem({ id: 'l3-del404', slug: 'AVR-DEL404', library: 'l3_test', title: 'Delete 404 Row', is_public: true, locked: false, share_active: false });
    let rejectDelete!: (err: unknown) => void;
    const deleteWithFn = vi.fn(() => new Promise((_, reject) => { rejectDelete = reject; }));
    const getFn = vi.fn(() => Promise.resolve({ items: [rowDel], total: 1, limit: 25, offset: 0 }));
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { get: getFn, deleteWith: deleteWithFn },
    });

    const view = render(<AdminReadingContent />);
    await screen.findByText('Delete 404 Row');

    fireEvent.click(screen.getByRole('button', { name: 'Xóa' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(deleteWithFn).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
    mocks.params = new URLSearchParams('library=l3_test');
    view.rerender(<AdminReadingContent />);
    await screen.findByText('Delete 404 Row');

    await act(async () => {
      rejectDelete({ status: 404, message: 'not found' });
      await Promise.resolve();
    });
    expect(await screen.findByText(/Bài AVR-DEL404 không tìm thấy/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Xóa' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Ẩn khỏi web' }) as HTMLButtonElement).disabled).toBe(true);

    // B) Mutating an L3 row on page 2 where updated_at desc moves it to page 1 avoids false stale warning while KEEPING pendingRows locked until page 1 actually confirms the updated row.
    cleanup();
    const rowP2 = contentItem({ id: 'l3-p2', slug: 'AVR-P2', library: 'l3_test', title: 'Page Two Row', is_public: true, locked: false, share_active: false });
    const rowOtherP2 = contentItem({ id: 'l3-other', slug: 'AVR-OTHER', library: 'l3_test', title: 'Other Page Two', is_public: true, locked: false, share_active: false });
    let hiddenOnServer = false;
    let page1ReturnsFresh = false;
    mocks.params = new URLSearchParams('library=l3_test&page=2');
    const getPage2Fn = vi.fn((url: string) => {
      if (url.includes('identity=')) {
        return Promise.resolve({ items: [{ ...rowP2, is_public: !hiddenOnServer }], total: 1, limit: 1, offset: 0 });
      }
      if (url.includes('offset=25')) {
        return Promise.resolve({
          items: hiddenOnServer ? [rowOtherP2] : [rowP2],
          total: 26,
          limit: 25,
          offset: 25,
        });
      }
      return Promise.resolve({
        items: [{ ...rowP2, is_public: !page1ReturnsFresh }],
        total: 26,
        limit: 25,
        offset: 0,
      });
    });
    const patchPage2Fn = vi.fn(() => {
      hiddenOnServer = true;
      return Promise.resolve({ test_id: rowP2.slug, is_public: false });
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { get: getPage2Fn, patch: patchPage2Fn },
    });

    const origReplaceState = window.history.replaceState.bind(window.history);
    origReplaceState(null, '', '/admin/reading/content?library=l3_test&page=2');
    const page2View = render(<AdminReadingContent />);
    const replaceSpy = vi.spyOn(window.history, 'replaceState').mockImplementation((_state, _title, nextUrl) => {
      const nextStr = String(nextUrl || '');
      origReplaceState(_state, _title, nextStr);
      const qIndex = nextStr.indexOf('?');
      mocks.params = new URLSearchParams(qIndex >= 0 ? nextStr.slice(qIndex + 1) : '');
      page2View.rerender(<AdminReadingContent />);
    });
    await screen.findByText('Page Two Row');

    fireEvent.click(screen.getByRole('button', { name: 'Ẩn khỏi web' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText('Đã ẩn đề khỏi kho tự luyện.')).toBeTruthy();
    expect(screen.queryByText(/danh sách trả về vẫn là bản cũ/)).toBeNull();
    expect(await screen.findByText('Other Page Two')).toBeTruthy();

    // Navigating back to page 1 when page 1 still serves stale is_public: true MUST keep the row locked/disabled!
    fireEvent.click(screen.getByRole('button', { name: '← Trước' }));
    await screen.findByText('Page Two Row');
    expect((screen.getByRole('button', { name: 'Ẩn khỏi web' }) as HTMLButtonElement).disabled).toBe(true);
    // L1: active-tab click on page 1 is a no-op and preserves the banner.
    fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
    expect(screen.getByText('Đã ẩn đề khỏi kho tự luyện.')).toBeTruthy();
    // Once page 1 returns fresh is_public: false, pending clears and action unlocks.
    page1ReturnsFresh = true;
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Mở công khai' }) as HTMLButtonElement).disabled).toBe(false));
    replaceSpy.mockRestore();

    // C) Share generate + canonical readback OK + stale 200 list GET keeps shareUrl copyable while disabling repeat share/revoke.
    cleanup();
    mocks.params = new URLSearchParams('library=l3_test');
    const rowShare = contentItem({ id: 'l3-sh', slug: 'AVR-SH', library: 'l3_test', title: 'Share Stale Row', is_public: true, locked: false, share_active: false });
    const getShareFn = vi.fn((url: string) => {
      if (url.includes('identity=')) {
        return Promise.resolve({ items: [{ ...rowShare, share_active: true, share_expires_at: '2026-12-20T00:00:00Z' }], total: 1, limit: 1, offset: 0 });
      }
      return Promise.resolve({ items: [rowShare], total: 1, limit: 25, offset: 0 });
    });
    const postShareFn = vi.fn().mockResolvedValue({ test_id: rowShare.slug, share: { token: 'tok-fresh-123', expires_at: '2026-12-20T00:00:00Z' } });
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { get: getShareFn, post: postShareFn },
    });

    render(<AdminReadingContent />);
    await screen.findByText('Share Stale Row');
    fireEvent.click(screen.getByRole('button', { name: 'Chia sẻ' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo link' }));

    const urlInput = await within(dialog).findByLabelText('Sao chép link mới ngay') as HTMLInputElement;
    expect(urlInput.value).toContain('tok-fresh-123');
    expect(urlInput.disabled).toBe(false);
    expect(within(dialog).getByText(/Danh sách chưa đồng bộ trạng thái chia sẻ mới/)).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Tạo lại link' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByRole('button', { name: 'Hủy link' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByRole('button', { name: 'Đóng' }) as HTMLButtonElement).disabled).toBe(false);
    expect(postShareFn).toHaveBeenCalledTimes(1);
  });

  it('Round 5 fail-closed guards: rejects missing/coerced is_public, keeps deleted pending across malformedCount > 0, and clears stale banner on clean sync', async () => {
    // 1) Row with missing is_public + exam_only: true renders neutral label and disabled toggle (never guesses !exam_only).
    mocks.params = new URLSearchParams('library=l3_test');
    const ambiguousRow = contentItem({ id: 'l3-amb', slug: 'AVR-AMB', library: 'l3_test', title: 'Ambiguous Public Row', exam_only: true });
    delete (ambiguousRow as Record<string, unknown>).is_public;
    const validRow = contentItem({ id: 'l3-ok', slug: 'AVR-OK', library: 'l3_test', title: 'Valid Public Row', is_public: true, locked: false, share_active: false });
    const canonicalMode: 'bad-string' | 'boolean-false' = 'bad-string';
    let listMode: 'boolean-true' | 'bad-string' | 'boolean-false' = 'boolean-true';

    const getFn = vi.fn((url: string) => {
      if (url.includes('identity=')) {
        return Promise.resolve({
          items: [{ ...validRow, is_public: canonicalMode === 'boolean-false' ? false : 'false' }],
          total: 1,
          limit: 1,
          offset: 0,
        });
      }
      return Promise.resolve({
        items: [
          ambiguousRow,
          { ...validRow, is_public: listMode === 'boolean-true' ? true : listMode === 'boolean-false' ? false : 'false' },
        ],
        total: 2,
        limit: 25,
        offset: 0,
      });
    });
    const patchFn = vi.fn(() => {
      listMode = 'bad-string';
      return Promise.resolve({ test_id: validRow.slug, is_public: false });
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { get: getFn, patch: patchFn },
    });

    render(<AdminReadingContent />);
    await screen.findByText('Ambiguous Public Row');
    const ambiguousTr = screen.getByText('Ambiguous Public Row').closest('tr') as HTMLElement;
    const ambiguousBtn = within(ambiguousTr).getByRole('button', { name: 'Chưa rõ hiển thị' }) as HTMLButtonElement;
    expect(ambiguousBtn.disabled).toBe(true);
    expect(within(ambiguousTr).getAllByText('Chưa rõ hiển thị').length).toBeGreaterThanOrEqual(2);

    // Trigger visibility toggle on Valid Public Row while canonical readback returns string "false" -> fails closed & locks row.
    const validTr = screen.getByText('Valid Public Row').closest('tr') as HTMLElement;
    fireEvent.click(within(validTr).getByRole('button', { name: 'Ẩn khỏi web' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText(/Canonical readback chưa phản ánh visibility/)).toBeTruthy();
    expect(screen.queryByText('Đã ẩn đề khỏi kho tự luyện.')).toBeNull();
    expect((within(validTr).getByRole('button', { name: 'Ẩn khỏi web' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(validTr).getByRole('button', { name: 'Khóa' }) as HTMLButtonElement).disabled).toBe(true);

    // Refresh while list still sends coerced string "false" keeps row pending & preserves stale warning banner.
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect((within(validTr).getByRole('button', { name: 'Chưa rõ hiển thị' }) as HTMLButtonElement).disabled).toBe(true));
    expect((within(validTr).getByRole('button', { name: 'Khóa' }) as HTMLButtonElement).disabled).toBe(true);

    // Refresh with real boolean is_public: false clears pendingRows, unlocks row, and clears stale warning banner (L1).
    listMode = 'boolean-false';
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect((within(validTr).getByRole('button', { name: 'Mở công khai' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText(/Canonical readback chưa phản ánh visibility/)).toBeNull();

    // 2) M2: L1/L2 delete with canonicalConfirmed=true must NOT clear pendingRows when list has malformedCount > 0.
    cleanup();
    mocks.params = new URLSearchParams('library=l1_vocab');
    const vocabRow = contentItem({ id: 'l1-mal', slug: 'L1-MAL', library: 'l1_vocab', title: 'Vocab Malformed Sync' });
    let deleteListPhase: 'initial' | 'malformed' | 'stale' | 'clean' = 'initial';
    const getDeleteFn = vi.fn((url: string) => {
      if (url.includes('identity=')) {
        return Promise.resolve({ items: [], total: 0, limit: 1, offset: 0 });
      }
      if (deleteListPhase === 'initial' || deleteListPhase === 'stale') {
        return Promise.resolve({ items: [vocabRow], total: 1, limit: 25, offset: 0 });
      }
      if (deleteListPhase === 'malformed') {
        return Promise.resolve({ items: [{ id: 'corrupt-deleted-row' }], total: 1, limit: 25, offset: 0 });
      }
      return Promise.resolve({ items: [], total: 0, limit: 25, offset: 0 });
    });
    const deleteWithFn = vi.fn(() => {
      deleteListPhase = 'malformed';
      return Promise.resolve({ slug: vocabRow.slug, action: 'deleted' });
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { get: getDeleteFn, deleteWith: deleteWithFn },
    });

    render(<AdminReadingContent />);
    await screen.findByText('Vocab Malformed Sync');
    fireEvent.click(screen.getByRole('button', { name: 'Xóa' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText(/danh sách trả về vẫn là bản cũ/)).toBeTruthy();
    expect(screen.queryByText('Đã xóa nội dung khỏi thư viện.')).toBeNull();

    // Next refresh returns stale row -> still locked because malformed response did NOT clear pendingRows!
    deleteListPhase = 'stale';
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await screen.findByText('Vocab Malformed Sync');
    expect((screen.getByRole('button', { name: 'Xóa' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Sửa' }) as HTMLButtonElement).disabled).toBe(true);

    // Clean empty refresh (malformedCount === 0) drains pendingRows and clears stale warning banner (L1).
    deleteListPhase = 'clean';
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await screen.findByText('Chưa có nội dung trong nhóm này');
    expect(screen.queryByText(/danh sách trả về vẫn là bản cũ/)).toBeNull();
  });
});
