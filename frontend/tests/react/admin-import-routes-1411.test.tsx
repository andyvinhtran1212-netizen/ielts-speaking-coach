import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const nav = { pathname: '/admin/reading/import', search: new URLSearchParams() };
const replaceMock = vi.fn();
const notFoundMock = vi.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
});
const redirectMock = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => nav.search,
  useRouter: () => ({ replace: replaceMock, push: vi.fn(), refresh: vi.fn() }),
  notFound: () => notFoundMock(),
  redirect: (url: string) => redirectMock(url),
}));

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test', full_name: 'Admin' }),
  AdminAccessGate: ({ children }: { children: React.ReactNode }) => <div data-testid="admin-gate">{children}</div>,
}));

vi.mock('@/lib/browser-api', () => ({
  getBrowserJsonWith: vi.fn(async () => ({ queues: {} })),
  postBrowserJsonAt: vi.fn(async () => ({})),
}));

import { AdminReadingContent } from '@/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content';
import { AdminWritingTips } from '@/app/(authed-admin-writing-tips)/admin/writing/tips/admin-writing-tips';
import AdminReadingImportPage from '@/app/(authed-admin-reading-content)/admin/reading/import/page';
import AdminWritingTipsImportPage from '@/app/(authed-admin-writing-tips)/admin/writing/tips/import/page';
import AdminReadingContentPage from '@/app/(authed-admin-reading-content)/admin/reading/content/page';
import AdminWritingTipsPage from '@/app/(authed-admin-writing-tips)/admin/writing/tips/page';
import { HiddenImportBanner } from '@/components/admin/admin-frame';
import { HIDDEN_IMPORT_COPY, hiddenImportBack } from '@/lib/admin-frame-model.mjs';

const origFlag = process.env.ADMIN_FRAME_V2;

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  nav.pathname = '/admin/reading/import';
  nav.search = new URLSearchParams();
  window.history.replaceState(null, '', '/admin/reading/import');
});

afterEach(() => {
  cleanup();
  if (origFlag === undefined) delete process.env.ADMIN_FRAME_V2;
  else process.env.ADMIN_FRAME_V2 = origFlag;
});

it('maps hiddenImportBack to the matching skill tab for all six routes', () => {
  expect(hiddenImportBack('/admin/reading/import')).toBe('/admin/reading?tab=items');
  expect(hiddenImportBack('/admin/writing/tips/import')).toBe('/admin/writing?tab=items&type=tips');
  expect(hiddenImportBack('/admin/vocab/content')).toBe('/admin/vocab');
  expect(hiddenImportBack('/admin/vocab/quiz')).toBe('/admin/vocab');
  expect(hiddenImportBack('/admin/listening/import-drills')).toBe('/admin/listening');
  expect(hiddenImportBack('/admin/listening/import-fulltest')).toBe('/admin/listening');
});

it('returns 404 when ADMIN_FRAME_V2 is off, keeps AdminAccessGate when on, and old URLs still redirect', async () => {
  delete process.env.ADMIN_FRAME_V2;
  expect(() => AdminReadingImportPage()).toThrow('NEXT_NOT_FOUND');
  expect(() => AdminWritingTipsImportPage()).toThrow('NEXT_NOT_FOUND');

  process.env.ADMIN_FRAME_V2 = '1';
  expect(AdminReadingImportPage()).toBeTruthy();
  expect(AdminWritingTipsImportPage()).toBeTruthy();

  await expect(AdminReadingContentPage({ searchParams: Promise.resolve({ library: 'l3_test', page: '2' }) }))
    .rejects.toThrow('NEXT_REDIRECT:/admin/reading?tab=items&library=l3_test&page=2');
  await expect(AdminWritingTipsPage({ searchParams: Promise.resolve({ task_type: 'task_2', q: 'intro' }) }))
    .rejects.toThrow('NEXT_REDIRECT:/admin/writing?tab=items&type=tips&task_type=task_2&q=intro');
});

it('shows banner + two buttons until Vẫn mở, remembers per tab, and points Về trang nội dung correctly', async () => {
  for (const [pattern, expectedBack] of [
    ['/admin/reading/import', '/admin/reading?tab=items'],
    ['/admin/writing/tips/import', '/admin/writing?tab=items&type=tips'],
  ] as const) {
    const view = render(<HiddenImportBanner pattern={pattern}><div>Import form</div></HiddenImportBanner>);
    expect(screen.getByText(HIDDEN_IMPORT_COPY.title)).toBeTruthy();
    expect(screen.queryByText('Import form')).toBeNull();
    expect(screen.getByRole('link', { name: HIDDEN_IMPORT_COPY.back }).getAttribute('href')).toBe(expectedBack);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: HIDDEN_IMPORT_COPY.open }));
    });
    expect(screen.getByText('Import form')).toBeTruthy();
    view.unmount();

    // Reload in same tab stays open.
    render(<HiddenImportBanner pattern={pattern}><div>Import form</div></HiddenImportBanner>);
    await waitFor(() => expect(screen.getByText('Import form')).toBeTruthy());
    cleanup();
  }
});

it('keeps /admin/reading/import URL and L3 audience preview intact across filter changes and sends chosen audience', async () => {
  const get = vi.fn(async () => ({
    items: [{
      id: 'rd-1', slug: 'fake-l3', library: 'l3_test', title: 'Đề giả L3',
      status: 'published', difficulty_level: null, skill_focus: null, topic_tags: [],
      exam_only: false, is_public: true, locked: false, share_active: false,
      share_expires_at: null, updated_at: null, created_at: null,
    }],
    total: 1, limit: 25, offset: 0,
  }));
  const upload = vi.fn(async (url: string) => ({
    dry_run: url.includes('dry_run=true'),
    parsed_data: {
      content_type: 'reading_full_test',
      library: 'l3_test',
      test_id: 'fake-l3',
      title: 'Đề giả L3',
      published: true,
    },
    validation_errors: [],
    warnings: [],
    existing_test: null,
    action: url.includes('dry_run=false') ? 'created' : null,
    committed_id: url.includes('dry_run=false') ? 'rd-1' : null,
    status: 'published',
    is_public: url.includes('audience=library'),
    exam_only: !url.includes('audience=library'),
  }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, upload, post: vi.fn(), patch: vi.fn(), delete: vi.fn() } });

  const { container } = render(<AdminReadingContent basePath="/admin/reading/import" />);
  await waitFor(() => expect(get).toHaveBeenCalled());

  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  const fakeFile = new File(['---\ntitle: Fake\npublished: true\n---\nBody'], 'fake-l3.md', { type: 'text/markdown' });
  fireEvent.change(input, { target: { files: [fakeFile] } });

  const libRadio = await screen.findByLabelText(/Đưa ra thư viện/i);
  expect(screen.getByLabelText(/Chỉ dùng trong kỳ thi/i)).toBeTruthy();
  fireEvent.click(libRadio);

  // Switch filter: URL stays on /admin/reading/import, file & preview remain!
  fireEvent.click(screen.getByRole('tab', { name: 'L3 Test' }));
  expect(window.location.pathname).toBe('/admin/reading/import');
  expect(window.location.search).toContain('library=l3_test');
  expect(screen.getByText('fake-l3.md')).toBeTruthy();
  expect((screen.getByLabelText(/Đưa ra thư viện/i) as HTMLInputElement).checked).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Lưu và xác minh' }));
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
  expect(upload.mock.calls[1][0]).toContain('audience=library');
});

it('keeps /admin/writing/tips/import URL and selected file intact when changing filters', async () => {
  nav.pathname = '/admin/writing/tips/import';
  const get = vi.fn(async () => ({ tips: [] }));
  const upload = vi.fn(async () => ({
    dry_run: true,
    validation_errors: [],
    parsed_data: {
      content_type: 'tip',
      title: 'Mẹo giả',
      slug: 'meo-gia',
      task_type: 'task_2',
      category: null,
      published: false,
      display_order: 0,
      type_data: {},
      body_markdown: 'Nội dung giả',
    },
  }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, upload, post: vi.fn(), patch: vi.fn(), delete: vi.fn() } });

  const { container } = render(<AdminWritingTips basePath="/admin/writing/tips/import" />);
  await waitFor(() => expect(get).toHaveBeenCalled());

  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  const fakeFile = new File(['---\ntitle: Mẹo giả\n---\nNội dung'], 'meo-gia.md', { type: 'text/markdown' });
  fireEvent.change(input, { target: { files: [fakeFile] } });
  expect(await screen.findByText('meo-gia.md')).toBeTruthy();
  expect(await screen.findByText('Mẹo giả')).toBeTruthy();

  fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'task_2' } });
  expect(replaceMock).toHaveBeenCalledWith('/admin/writing/tips/import?task_type=task_2', { scroll: false });
  expect(screen.getByText('meo-gia.md')).toBeTruthy();
  expect(screen.getByText('Mẹo giả')).toBeTruthy();
});
