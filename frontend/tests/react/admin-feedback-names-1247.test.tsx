import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminFeedback } from '@/app/(authed-admin)/(feedback)/admin/feedback/admin-feedback';

const nav = { params: new URLSearchParams(), replace: vi.fn() };

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => nav.params,
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-a' }) }));

afterEach(() => {
  cleanup();
  nav.params = new URLSearchParams();
  nav.replace.mockReset();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const baseInbox = (overrides: Record<string, unknown>) => ({
  data_status: 'complete',
  snapshot_to: '2026-12-28T00:00:00Z',
  skill: null,
  feedback_type: null,
  status: 'new',
  test_id: null,
  truncated: false,
  malformed_count: 0,
  groups: [],
  ...overrides,
});

it('renders mock exam titles with published exam link and archived exam without link', async () => {
  const pubId = '11111111-1111-4111-8111-111111111111';
  const archId = '22222222-2222-4222-8222-222222222222';
  const rCode = `MOCK-${pubId}-READING`;
  const lCode = `MOCK-${archId}-LISTENING`;
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => baseInbox({
        count: 2,
        items: [
          { id: 'f1', type: 'flag', skill: 'reading', status: 'new', test_id: rCode, q_num: 2, identity_kind: 'user', created_at: '2026-12-27T10:00:00Z' },
          { id: 'f2', type: 'report', skill: 'listening', status: 'new', test_id: lCode, q_num: 5, category: 'audio_issue', identity_kind: 'user', created_at: '2026-12-27T09:00:00Z' },
        ],
        names: [
          { skill: 'reading', test_id: rCode, title: 'Đề Đọc Rất Dài Không Được Tràn Màn Hình 390px', content_id: 'rt-1', content_status: 'published', content_linkable: true, exam_id: pubId, exam_title: 'Kỳ thi tháng 12', exam_status: 'published' },
          { skill: 'listening', test_id: lCode, title: 'Đề Nghe Đã Cất', content_id: 'lt-arch', content_status: 'archived', content_linkable: false, exam_id: archId, exam_title: 'Kỳ thi cũ', exam_status: 'archived' },
        ],
      })),
    },
  });

  render(<AdminFeedback />);

  const pubHeading = await screen.findByRole('heading', { name: 'Đề Đọc Rất Dài Không Được Tràn Màn Hình 390px' });
  const pubGroup = pubHeading.closest('section.afd-group') as HTMLElement;
  expect(within(pubGroup).getAllByText(rCode).length).toBeGreaterThanOrEqual(2);
  const pubExamLinks = within(pubGroup).getAllByRole('link', { name: 'Kỳ thi tháng 12' });
  expect(pubExamLinks[0].getAttribute('href')).toBe(`/admin/mock-live?exam_id=${pubId}`);

  const archHeading = screen.getByRole('heading', { name: 'Đề Nghe Đã Cất' });
  const archGroup = archHeading.closest('section.afd-group') as HTMLElement;
  expect(within(archGroup).queryByRole('link', { name: 'Kỳ thi cũ' })).toBeNull();
  expect(within(archGroup).getAllByText('Kỳ thi cũ').length).toBeGreaterThanOrEqual(2);
  // Multiple archived rows → content_linkable=false → falls back to list page, not direct UUID.
  expect(within(archGroup).getByRole('link', { name: 'Đề Nghe Đã Cất · Câu 5' }).getAttribute('href')).toBe('/admin/listening/tests');
});

it('links directly to Listening test UUID when linkable and separates same code across skills', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => baseInbox({
        count: 3,
        items: [
          { id: 'f1', type: 'flag', skill: 'reading', status: 'new', test_id: 'SAME', q_num: 1, identity_kind: 'user', created_at: '2026-12-27T10:00:00Z' },
          { id: 'f2', type: 'flag', skill: 'listening', status: 'new', test_id: 'SAME', q_num: 3, identity_kind: 'user', created_at: '2026-12-27T09:00:00Z' },
          { id: 'f3', type: 'report', skill: 'listening', status: 'new', test_id: 'exercise:ex-1', q_num: null, category: 'audio_issue', identity_kind: 'user', created_at: '2026-12-27T08:00:00Z' },
        ],
        names: [
          { skill: 'reading', test_id: 'SAME', title: 'Reading Same Name', content_id: 'r-1', content_status: 'published', content_linkable: true },
          { skill: 'listening', test_id: 'SAME', title: 'Listening Active Name', content_id: 'l-active-uuid', content_status: 'published', content_linkable: true },
          { skill: 'listening', test_id: 'exercise:ex-1', title: 'Standalone Audio Clip', content_id: 'ex-1', content_status: 'published', content_linkable: true },
        ],
      })),
    },
  });

  render(<AdminFeedback />);

  expect(await screen.findByRole('heading', { name: 'Reading Same Name' })).toBeTruthy();
  const lisHeading = screen.getByRole('heading', { name: 'Listening Active Name' });
  const lisGroup = lisHeading.closest('section.afd-group') as HTMLElement;
  expect(within(lisGroup).getByRole('link', { name: 'Listening Active Name · Câu 3' }).getAttribute('href')).toBe('/admin/listening/tests/l-active-uuid');
  expect(screen.getByRole('heading', { name: 'Standalone Audio Clip' })).toBeTruthy();
});

it('falls back to raw code when server omits names block', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => baseInbox({
        count: 1,
        items: [
          { id: 'f1', type: 'flag', skill: 'reading', status: 'new', test_id: 'LEGACY-CODE', q_num: 4, identity_kind: 'user', created_at: '2026-12-27T10:00:00Z' },
        ],
      })),
    },
  });

  render(<AdminFeedback />);
  expect(await screen.findByRole('heading', { name: 'LEGACY-CODE' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'LEGACY-CODE · Câu 4' }).getAttribute('href')).toBe('/admin/reading/preview?test_id=LEGACY-CODE#q4');
});
