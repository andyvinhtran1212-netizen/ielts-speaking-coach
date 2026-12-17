import { cleanup, render, screen } from '@testing-library/react';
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

it('renders Vietnamese triage, identity, snapshot, and group summary copy while keeping pinned Flag bài giải filter', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => ({
        data_status: 'complete',
        snapshot_to: '2026-08-12T08:00:00Z',
        skill: null,
        feedback_type: null,
        status: 'new',
        test_id: null,
        truncated: false,
        malformed_count: 0,
        count: 1,
        groups: [],
        items: [
          {
            id: 'f1',
            type: 'flag',
            skill: 'reading',
            status: 'new',
            test_id: 'RD-101',
            q_num: 4,
            rating_de: null,
            rating_audio: null,
            category: null,
            note: 'Giải thích chưa khớp đoạn 2',
            identity_kind: 'anonymous',
            created_at: '2026-08-12T07:00:00Z',
          },
        ],
      })),
    },
  });

  render(<AdminFeedback />);
  expect(screen.getByRole('heading', { name: 'Phản hồi người học' })).toBeTruthy();
  expect(screen.getByText('Phân loại đánh giá, báo lỗi đề và báo sai bài giải từ Reading, Listening và Vocabulary.')).toBeTruthy();
  expect(screen.queryByText(/Triage/i)).toBeNull();
  expect(screen.getByRole('button', { name: 'Flag bài giải' })).toBeTruthy();

  expect(await screen.findByText('Ẩn danh qua liên kết chia sẻ')).toBeTruthy();
  expect(screen.queryByText(/share-link/i)).toBeNull();
  expect(screen.getByText(/Mốc dữ liệu UTC/)).toBeTruthy();
  expect(screen.queryByText(/Snapshot UTC/i)).toBeNull();
  expect(screen.getByText('Báo lỗi & báo sai')).toBeTruthy();
  expect(screen.queryByText('Báo lỗi & flag')).toBeNull();
  expect(screen.getByText('1 báo sai bài giải')).toBeTruthy();
  expect(screen.queryByText('1 flag')).toBeNull();
  expect(screen.getAllByText('Flag bài giải').length).toBeGreaterThanOrEqual(2);
});
