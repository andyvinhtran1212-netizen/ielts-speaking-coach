import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminAiUsage } from '@/app/(authed-admin-system)/admin/system/ai-usage/admin-ai-usage';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('days=7') }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('renders Vietnamese ledger, pricing, model-log, and empty-state copy while preserving pinned invariants', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => ({
        overall: {
          calls: 3,
          priced_calls: 2,
          unpriced_calls: 1,
          failed_calls: 0,
          legacy_repriced_calls: 2,
          cost_usd: 0.125,
          by_service: { claude: { calls: 3, priced_calls: 2, unpriced_calls: 1, cost_usd: 0.125 } },
        },
        per_user: [],
        meta: {
          query_limit: 10000,
          returned_rows: 3,
          total_matching_rows: 3,
          truncated: false,
          ledger_schema_legacy: true,
          supplemental_writing_rows: 4,
          writing_source_returned_rows: 4,
          writing_source_total_rows: 10,
          writing_source_truncated: true,
          writing_lookup_failed: true,
        },
      })),
    },
  });

  render(<AdminAiUsage />);
  expect(screen.getByRole('heading', { name: 'Chi phí AI' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '← Hệ thống' }).getAttribute('href')).toBe('/admin/system');

  expect(await screen.findByText('Sổ ghi đang chạy cấu trúc tương thích cũ; cần áp dụng migration 284 để có đầy đủ trạng thái, tính năng và chống trùng.')).toBeTruthy();
  expect(screen.getByText(/Nguồn Writing lịch sử đã chạm giới hạn 4 \/ 10 dòng/)).toBeTruthy();
  expect(screen.getByText('Không đọc được log Writing lịch sử; tổng chi phí hiện tại có thể thiếu các lượt chấm trước khi sổ ghi mới được bật.')).toBeTruthy();
  expect(screen.getByText(/Đã bổ sung 4 lượt chấm Writing cũ/)).toBeTruthy();
  expect(screen.getByText('1 lượt gọi chưa có đơn giá USD trong bảng giá; tổng tiền bên dưới chưa bao gồm các lượt này.')).toBeTruthy();
  expect(screen.getByText('2 nhật ký cũ đã được tính lại bằng bảng giá theo mô hình; dữ liệu gốc không bị sửa.')).toBeTruthy();
  expect(screen.getByText('Chưa có nhật ký sử dụng AI trong phạm vi này.')).toBeTruthy();

  expect(screen.queryByText(/Ledger đang chạy schema|trước khi ledger mới|trong catalog|log cũ|theo model|Chưa có log sử dụng AI/)).toBeNull();
});

it('says from which day the account list counts, next to totals that are complete', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => ({
        overall: { calls: 22000, cost_usd: 137.14, by_service: {} },
        per_user: [{ user_id: 'u1', email: 'an@example.com', display_name: 'An', calls: 20000, cost_usd: 124.76, by_service: {} }],
        meta: {
          query_limit: 20000, returned_rows: 22000, total_matching_rows: 22000, truncated: false,
          per_user_truncated: true, per_user_from: '2026-11-26T01:00:00+00:00',
        },
      })),
    },
  });

  render(<AdminAiUsage />);

  expect(await screen.findByText('Danh sách theo người chỉ tính từ 26/11. Số tổng ở trên vẫn đủ.')).toBeTruthy();
  expect(screen.getByText('Đã tổng hợp đủ 22.000 / 22.000 log trong phạm vi.')).toBeTruthy();
  // More accounts may exist before that day, so their number is a minimum.
  expect(screen.getByText('Người dùng / nguồn').nextElementSibling?.textContent).toBe('≥ 1');
});
