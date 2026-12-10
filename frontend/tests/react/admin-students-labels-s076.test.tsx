import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-asd-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('@/lib/admin-students-api', () => ({
  getAdminStudents: vi.fn(async () => [
    {
      id: 'st-1',
      student_code: 'HV01',
      full_name: 'Nguyễn An',
      user_id: 'u-1',
      cohort_id: 'c1',
      cohort_name: null,
      cohort_lookup_failed: true,
      membership_lookup_failed: false,
      cohorts: [{ id: 'c1', name: null, is_primary: true }],
      target_band: 7.0,
      current_band_estimate: 6.0,
      target_date: null,
      persona_notes: null,
      archived_at: null,
      archive_reason: null,
    },
  ]),
}));

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(async () => ({ cohorts: [{ id: 'c1', name: 'IELTS C1' }] })),
}));

import { AdminStudentsDirectory } from '@/app/(authed-admin)/(students)/admin/students/admin-students-directory';

let upload: ReturnType<typeof vi.fn>;

beforeEach(() => {
  upload = vi.fn(async () => ({ imported: 2, errors: ['Dòng 3: thiếu họ tên'] }));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => []),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
      upload,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-ADMIN-STUDENTS-LABELS — localized AdminStudentsDirectory copy', () => {
  it('localizes header, result bar, and CSV import banner while keeping pinned lookup/CSV strings intact', async () => {
    const { container } = render(<AdminStudentsDirectory />);

    expect(await screen.findByText('Nguyễn An')).toBeTruthy();
    expect(screen.getByText('Quản lý hồ sơ học viên, xếp lớp và nhập CSV từ dữ liệu máy chủ chuẩn.')).toBeTruthy();
    expect(screen.getByText('Kết quả tìm kiếm từ máy chủ.')).toBeTruthy();
    expect(screen.getByText('⚠ lookup failed')).toBeTruthy();

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const csv = new File(['student_code,full_name\nHV02,Bình\n'], 'students.csv', { type: 'text/csv' });
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [csv] } });
    });

    expect(await screen.findByText('Đã nhập 2 học viên; 1 dòng cần kiểm tra.')).toBeTruthy();
    expect(screen.getByText('1 dòng CSV chưa import được')).toBeTruthy();
    expect(screen.queryByText(/dữ liệu backend chuẩn|tìm kiếm từ backend|Đã import /)).toBeNull();
  });
});
