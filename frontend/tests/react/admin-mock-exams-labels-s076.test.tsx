import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOCK_WORKFLOW_STEPS } from '@/components/admin/mock-workflow';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-mex-1', email: 'admin@local', role: 'admin' }),
}));

vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(async () => ({ cohorts: [{ id: 'c1', name: 'IELTS C1' }] })),
}));

import { AdminMockExams } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/admin-mock-exams';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-MOCK-EXAMS-LABELS — localized AdminMockExams copy', () => {
  it('renders localized workflow, warnings, and preserves pinned Publish & snapshot strings', async () => {
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/mock-exams') {
        return {
          exams: [
            { id: 'd1', code: 'DRAFT-1', title: 'Đề nháp', status: 'draft', exam_mode: 'sequential', is_open: false, active_section: 'not_started', cohort_id: 'c1' },
            { id: 'p1', code: 'PUB-1', title: 'Đề đã mở', status: 'published', exam_mode: 'sequential', is_open: false, active_section: 'not_started', cohort_id: 'c1' },
            { id: 'bad', status: 'mystery' },
          ],
        };
      }
      if (url === '/admin/mock-exams/p1/section-progress') {
        return { active_section: 'invalid' };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminMockExams />);

    expect(await screen.findByText('DRAFT-1')).toBeTruthy();
    expect(screen.getByText('Hiệu quả chữa bài')).toBeTruthy();
    expect(screen.getByText('Tạo bản nháp, gắn nội dung, giao đúng lớp và chuyển đề sang phòng thi trực tiếp.')).toBeTruthy();
    expect(screen.getByText('Phòng trực tiếp')).toBeTruthy();
    expect(screen.getByText('Quét thu & đối chiếu')).toBeTruthy();
    expect(screen.getByText('Công bố kết quả đã duyệt')).toBeTruthy();
    expect(screen.getByText('Tạo, phát hành và quản lý đề đã tạo')).toBeTruthy();
    expect(screen.getByText('Phát hành, giao lớp và chuyển đề sang phòng thi từ danh sách chính thức.')).toBeTruthy();
    expect(screen.getAllByText('Phát hành & giao').length).toBeGreaterThanOrEqual(2);

    const workflow = screen.getByRole('navigation', { name: 'Quy trình vận hành đề thi' });
    for (const [number, label, description] of MOCK_WORKFLOW_STEPS) {
      expect(within(workflow).getByText(number)).toBeTruthy();
      expect(within(workflow).getByText(label)).toBeTruthy();
      expect(within(workflow).getByText(description)).toBeTruthy();
    }
    const currentSteps = Array.from(workflow.querySelectorAll('.aop-workflow__step.is-current b')).map((el) => el.textContent);
    expect(currentSteps).toEqual(['01', '02']);

    expect(await screen.findByText('1 đề đã phát hành không tải được tiến độ; không chuyển phần khi thiếu dữ liệu.')).toBeTruthy();
    expect(screen.getByText('1 đề sai định dạng hoặc trùng mã đã bị loại khỏi màn hình.')).toBeTruthy();

    expect(screen.getByRole('button', { name: 'Publish & sẵn sàng giao' })).toBeTruthy();
    expect(screen.getAllByText('Đã publish').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Không có dữ liệu tiến độ đã tải; thao tác chuyển phần đã bị khóa.')).toBeTruthy();

    expect(screen.queryByText(/Correction performance|phòng thi live|Phòng live|Publish & gán lớp|Sweep & đối chiếu|Công bố canonical|Công bố kết quả chuẩn|danh sách canonical|danh sách chuẩn|Tạo, publish và quản lý|Publish & giao|Không có snapshot tiến độ|backend xác nhận|Claim hồ sơ|sai contract|snapshot thiếu/)).toBeNull();
  });

  it('shows localized contract and stale-refresh errors without English jargon', async () => {
    let call = 0;
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/mock-exams') {
        call += 1;
        if (call === 1) return { items: [] };
        return {
          exams: [{ id: 'd1', code: 'DRAFT-1', title: 'Đề nháp', status: 'draft', exam_mode: 'sequential', is_open: false, active_section: 'not_started', cohort_id: 'c1' }],
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminMockExams />);

    expect(await screen.findByText('Danh sách đề thi không đúng định dạng.')).toBeTruthy();
    expect(screen.queryByText(/sai contract/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    expect(await screen.findByText('DRAFT-1')).toBeTruthy();

    get.mockImplementationOnce(async () => ({ items: [] }));
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    expect(await screen.findByText(/Không làm mới được; đang giữ dữ liệu cũ\./)).toBeTruthy();
    expect(screen.queryByText(/snapshot cũ|sai contract/)).toBeNull();
  });
});
