import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminListeningFulltestImport } from '@/app/(authed-admin-listening)/admin/listening/import-fulltest/admin-listening-fulltest-import';

describe('AdminListeningFulltestImport Vietnamese localization (S076)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it('localizes eyebrows, file slots, templates and side rail while preserving pinned controls', async () => {
    render(<AdminListeningFulltestImport />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Kiểm tra pack' })).toBeTruthy();
    });

    expect(screen.getByRole('navigation', { name: 'Điều hướng phân cấp' })).toBeTruthy();
    expect(screen.getByText('Nhập đề đầy đủ')).toBeTruthy();
    expect(screen.getByText('Listening · Nhập liệu có kiểm soát')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Import một test, giữ trọn bằng chứng', level: 1 })).toBeTruthy();
    expect(screen.getByText('01 · Thành phần gói đề')).toBeTruthy();
    expect(screen.getByText('Tệp mẫu')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mẫu đề thi' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mẫu đáp án' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: /Pack này là Mini test/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ghi thành Draft' })).toBeTruthy();

    expect(screen.getByText('Điều kiện sẵn sàng')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Gói tệp chưa hoàn chỉnh', level: 2 })).toBeTruthy();
    expect(screen.getByText('Danh sách tệp đã chọn')).toBeTruthy();
    expect(screen.getByText('Bản nháp → Đã phát hành')).toBeTruthy();

    for (const label of [
      'Đề thi (Question Paper)',
      'Đáp án & giải thích (Solution)',
      'Bảng mốc thời gian (Timing map)',
      'Audio đầy đủ (MP3)',
    ]) {
      expect(screen.getAllByText(label).length).toBe(2);
    }

    for (const stale of [
      'Controlled ingestion',
      'Pack inventory',
      'Template',
      'Readiness gate',
      'File manifest',
      'Draft → Published',
      'Sẵn sàng ghi Draft',
      'Solution & answer key',
      'Timing map',
      'Full audio',
    ]) {
      expect(screen.queryByText(stale)).toBeNull();
    }
  });
});
