import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-writing-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import AdminWritingPage, { metadata } from '@/app/(authed-admin)/(writing)/admin/writing/page';

let prevAdminFrameV2: string | undefined;

beforeEach(() => {
  prevAdminFrameV2 = process.env.ADMIN_FRAME_V2;
  delete process.env.ADMIN_FRAME_V2;
});

afterEach(() => {
  if (prevAdminFrameV2 === undefined) {
    delete process.env.ADMIN_FRAME_V2;
  } else {
    process.env.ADMIN_FRAME_V2 = prevAdminFrameV2;
  }
  cleanup();
  vi.restoreAllMocks();
});

describe('AdminWritingPage S-076 localized labels', () => {
  it('localizes metadata, hero eyebrow, principle description, and card details while keeping pinned contracts', () => {
    expect(metadata.title).toBe('Writing workspace · Quản trị');

    const { container } = render(<AdminWritingPage />);

    expect(screen.getByRole('heading', { name: 'Writing workspace', level: 1 })).toBeTruthy();
    expect(screen.getByText('Writing · Vận hành')).toBeTruthy();
    expect(screen.getByText(/theo đúng thứ tự nhận xét đi từ hệ thống đến học viên/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Chuẩn bị → Chấm → Giao & theo dõi', level: 2 })).toBeTruthy();
    expect(screen.getByText('Chọn khu vực theo công việc cần làm; kiểm tra kết quả đã lưu trước khi chuyển sang bước tiếp theo.')).toBeTruthy();
    expect(screen.getByText(/Đưa bài qua đúng luồng, xử lý yêu cầu chấm lại và chỉ trả nhận xét đã được kiểm tra/)).toBeTruthy();
    expect(screen.getByText('Duyệt · Chấm · Trả bài · Không gian chấm 13 phần')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Thư viện prompt', level: 3 })).toBeTruthy();
    expect(screen.getByText('Markdown · Phát hành · Đối chiếu sau khi nhập')).toBeTruthy();

    const previewLink = screen.getByRole('link', { name: /Xem phía học viên/ });
    expect(previewLink.getAttribute('href')).toBe('/writing/dashboard');

    const queueCard = screen.getByRole('heading', { name: 'Hàng chờ chấm', level: 3 }).closest('a');
    expect(queueCard?.getAttribute('href')).toBe('/admin/writing/queue');
    const instructorQueueCard = screen.getByRole('heading', { name: 'Hàng chờ giáo viên', level: 3 }).closest('a');
    expect(instructorQueueCard?.getAttribute('href')).toBe('/admin/writing/instructor-queue');

    expect(container.querySelectorAll('a.wth-card[href]')).toHaveLength(9);
    expect(screen.getAllByText('Quản lý')).toHaveLength(9);

    expect(screen.queryByText('Writing · Operations')).toBeNull();
    expect(screen.queryByText(/Workspace 13 phần/i)).toBeNull();
    expect(screen.queryByText('Workspace chấm bài')).toBeNull();
    expect(screen.queryByText('Hàng đợi Instructor')).toBeNull();
    expect(screen.queryByText(/Chọn workspace theo công việc cần làm/)).toBeNull();
    expect(screen.queryByText(/theo đúng thứ tự feedback/)).toBeNull();
    expect(screen.queryByText(/qua đúng lane/)).toBeNull();
    expect(screen.queryByText(/chỉ phát feedback/)).toBeNull();
    expect(screen.queryByText(/sau import/)).toBeNull();
  });
});
