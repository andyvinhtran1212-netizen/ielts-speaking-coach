import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExamContentLibrary } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/exam-content-library';
import { getAdminExamContentPage } from '@/lib/admin-exam-content-api';

// jsdom has no showModal/close; the v2 dialogs are native <dialog> elements.
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

vi.mock('@/lib/admin-exam-content-api', () => ({ getAdminExamContentPage: vi.fn() }));

const get = vi.mocked(getAdminExamContentPage);
const cohorts = [{ id: 'c1', name: 'IELTS C1' }];

beforeEach(() => {
  get.mockReset();
  Object.defineProperty(window, 'api', { configurable: true, value: { patch: vi.fn(), post: vi.fn() } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-EXAM-CONTENT-LABELS — localized ExamContentLibrary copy', () => {
  it('renders localized library headings, table badges, and visibility dialog without English jargon', async () => {
    get.mockResolvedValue({
      items: [
        {
          id: 'p-draft',
          kind: 'reading',
          code: 'DRAFT-READ',
          title: 'Draft paper',
          status: 'draft',
          publish_ready: true,
          cohort_ids: ['c1'],
          mock_exams: [],
          is_public: true,
          public_practice_enabled: true,
          web_explanation_mode: 'disabled',
          web_explanation_ready: false,
        },
        {
          id: 'p-priv',
          kind: 'listening',
          code: 'PRIV-LIS',
          title: 'Private paper',
          status: 'published',
          publish_ready: true,
          cohort_ids: ['c1'],
          mock_exams: [],
          is_public: false,
          public_practice_enabled: false,
          web_explanation_mode: 'disabled',
          web_explanation_ready: false,
        },
      ],
      total: 2,
      total_complete: true,
      levels: [],
      levels_complete: true,
      failed_level_kinds: [],
      failed_kinds: [],
    } as never);

    render(<ExamContentLibrary accountId="admin-1" cohorts={cohorts} />);

    expect(await screen.findByText('DRAFT-READ')).toBeTruthy();
    expect(screen.getByText('Kho đề · duyệt, phát hành và giao bài')).toBeTruthy();
    expect(screen.getByText(/Kiểm tra đề bằng đúng giao diện học viên, xem chữa bài, phát hành, mở công khai và giao lớp/)).toBeTruthy();
    expect(screen.getByText('Đủ điều kiện phát hành')).toBeTruthy();
    expect(screen.getByText('Công khai sau phát hành')).toBeTruthy();
    expect(screen.getByText('Có lời giải trên web')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Publish', hidden: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Về draft', hidden: true })).toBeTruthy();
    expect(screen.queryByText(/Đủ điều kiện publish|Public sau publish|Có web explanation|Mở public/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Mở công khai', hidden: true }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Mở công khai', { selector: 'p' })).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Web explanation'), { target: { value: 'immediate_after_capture' } });
    expect(within(dialog).getByText('Bật lời giải web được xem là xác nhận duyệt đúng 40 lời giải của đề này. Hệ thống vẫn chặn nếu thiếu dữ liệu câu hoặc có lỗi đối chiếu, hiển thị.')).toBeTruthy();
    expect(within(dialog).queryByText(/Mở public|thiếu object|matcher\/serving blocker/)).toBeNull();
  });

  it('localizes cohort, assignment confidence, and status dialogs while preserving pinned buttons', async () => {
    get.mockResolvedValue({
      items: [
        {
          id: 'p-pub',
          kind: 'reading',
          code: 'PAPER-1',
          title: 'Published paper',
          status: 'published',
          publish_ready: true,
          cohort_ids: ['c1'],
          mock_exams: [],
          is_public: false,
          public_practice_enabled: false,
          web_explanation_mode: 'disabled',
          web_explanation_ready: false,
        },
      ],
      total: 1,
      total_complete: true,
      levels: [],
      levels_complete: true,
      failed_level_kinds: [],
      failed_kinds: [],
    } as never);

    render(<ExamContentLibrary accountId="admin-1" cohorts={cohorts} />);
    await screen.findByText('PAPER-1');

    fireEvent.click(screen.getByRole('button', { name: 'Phạm vi lớp', hidden: true }));
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Cập nhật danh sách lớp')).toBeTruthy();
    expect(within(dialog).queryByText('Replace set')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));

    fireEvent.click(screen.getByRole('button', { name: 'Giao cho lớp', hidden: true }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Web explanation'), { target: { value: 'immediate_after_capture' } });
    expect(within(dialog).getByRole('checkbox', { name: /Thu mức chắc chắn trước khi hiện lời giải/ })).toBeTruthy();
    expect(within(dialog).getByText('Khi bấm giao, hệ thống sẽ xác nhận duyệt đúng 40 lời giải của đề này. Đề thiếu dữ liệu câu hoặc có lỗi đối chiếu, hiển thị vẫn bị chặn.')).toBeTruthy();
    expect(within(dialog).getByText(/Lựa chọn lời giải web chỉ áp dụng cho bài giao này\./)).toBeTruthy();
    expect(within(dialog).queryByText(/Thu confidence|thiếu object|matcher\/serving blocker/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));

    fireEvent.click(screen.getByRole('button', { name: 'Về draft', hidden: true }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Đưa về bản nháp · PAPER-1' })).toBeTruthy();
    expect(within(dialog).queryByText(/Đưa về draft ·|Trạng thái public/)).toBeNull();
  });
});
