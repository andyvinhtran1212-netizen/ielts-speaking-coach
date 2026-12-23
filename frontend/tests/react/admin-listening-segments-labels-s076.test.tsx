import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminListeningSegments } from '@/app/(authed-admin-listening)/admin/listening/segments/admin-listening-segments';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

beforeEach(() => {
  // jsdom 26 has no HTMLDialogElement.showModal/close (AdminV2Dialog wraps native <dialog>).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const contentPayload = (transcript = 'Hello. World.') => ({
  id: 'content-seg',
  title: 'Coastal Lecture',
  transcript,
  audio_duration_seconds: 20,
  audio_signed_url: 'https://audio.fixture/test.mp3',
  status: 'published',
  source_type: 'upload_mp3',
  alignment_data: null,
});

const blockRow = {
  id: 'exercise-1',
  content_id: 'content-seg',
  exercise_type: 'dictation',
  order_num: 1,
  status: 'draft',
  updated_at: '2026-12-08T00:00:00Z',
  segments: [
    { idx: 0, transcript: 'Hello.', start_sec: 0, end_sec: 5 },
    { idx: 1, transcript: 'World.', start_sec: 5, end_sec: 10 },
  ],
};

const installApi = (exercises: unknown[], post: () => Promise<unknown> = async () => ({ ok: true })) => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.startsWith('/admin/listening/content/')) return contentPayload();
        return { exercises };
      }),
      post: vi.fn(post),
    },
  });
};

const firstSegmentTextarea = (container: HTMLElement) =>
  container.querySelector('.alse-segments li textarea') as HTMLTextAreaElement;

describe('K-D52-S076 AdminListeningSegments Vietnamese labels', () => {
  it('renders localized breadcrumb, hero, receipt, cards and aside while keeping pinned controls', async () => {
    sessionStorage.setItem(
      'alse-pending:admin-s076:content-seg',
      JSON.stringify({
        account: 'admin-s076',
        contentId: 'content-seg',
        startedAt: '2026-12-08T01:00:00Z',
        operation: {
          content_id: 'content-seg',
          exercise_type: 'dictation',
          order_num: 2,
          status: 'draft',
          expected_absent: true,
          segments: [],
        },
      }),
    );
    installApi([blockRow]);

    render(<AdminListeningSegments contentId="content-seg" requestedExerciseId={null} />);

    expect(await screen.findByRole('heading', { name: 'Phân câu và khóa timestamp' })).toBeTruthy();

    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(nav).getByRole('link', { name: 'Nội dung Listening' }).getAttribute('href')).toBe('/admin/listening');
    expect(screen.getByText('Listening · Soạn bài chép chính tả')).toBeTruthy();
    expect(screen.getByText('Âm thanh')).toBeTruthy();
    expect(screen.getByText('Nội dung gốc')).toBeTruthy();
    expect(screen.getByText('Khối')).toBeTruthy();
    expect(screen.getByText('Số câu')).toBeTruthy();
    expect(screen.getByText('Biên nhận chờ đối chiếu')).toBeTruthy();
    expect(screen.getByText('Đang chờ đối chiếu biên nhận')).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Âm thanh chuẩn' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Danh sách câu' })).toBeTruthy();
    expect(screen.getAllByText('Bản chép lời', { selector: 'span' }).length).toBe(2);
    expect(screen.getAllByText('Bắt đầu').length).toBe(2);
    expect(screen.getAllByText('Kết thúc').length).toBe(2);

    expect(screen.getByText('Định danh khối')).toBeTruthy();
    expect(screen.getByText('Mã bài tập')).toBeTruthy();
    expect(screen.getByText('Thứ tự')).toBeTruthy();
    expect(screen.getByText('Phiên bản')).toBeTruthy();
    expect(screen.getAllByText('Xuất bản').length).toBe(2);

    // Pinned controls and canonical copy remain intact
    expect(screen.getByRole('heading', { name: 'Transcript canonical' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Lượt lưu cần đối chiếu' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đối chiếu canonical' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm câu' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm Dictation block' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu bản nháp' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đánh dấu start câu 1' })).toBeTruthy();
    expect(screen.getByText('Trạng thái đích')).toBeTruthy();

    for (const replaced of [
      'Listening content',
      'Listening · Dictation authoring',
      'Audio',
      'Content',
      'Block',
      'Segments',
      'Pending receipt',
      'Audio canonical',
      'Transcript',
      'Start',
      'End',
      'Block identity',
      'Exercise ID',
      'Order',
      'Version',
      'Publication',
      'Đang chờ đối chiếu receipt',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized empty state and new-row labels while preserving expected_absent', async () => {
    installApi([]);

    const { container } = render(<AdminListeningSegments contentId="content-seg" requestedExerciseId={null} />);

    expect(await screen.findByText('Chưa có câu nào')).toBeTruthy();
    expect(screen.getByText('expected_absent')).toBeTruthy();
    expect(screen.queryByText('Chưa có segment')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Thêm câu' }));

    expect(container.querySelectorAll('.alse-segments li').length).toBe(1);
    expect(screen.getByText('Bản chép lời', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('Bắt đầu')).toBeTruthy();
    expect(screen.getByText('Kết thúc')).toBeTruthy();
    expect(screen.queryByText('Start')).toBeNull();
    expect(screen.queryByText('End')).toBeNull();
  });

  it('renders localized 409 conflict eyebrow and footer without Version conflict', async () => {
    const conflict = Object.assign(new Error('version conflict'), { status: 409 });
    installApi([blockRow], async () => {
      throw conflict;
    });

    const { container } = render(<AdminListeningSegments contentId="content-seg" requestedExerciseId={null} />);

    await screen.findByRole('heading', { name: 'Phân câu và khóa timestamp' });
    fireEvent.change(firstSegmentTextarea(container), { target: { value: 'Edited first.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bản nháp' }));

    expect(await screen.findByText('Xung đột phiên bản')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Block đã đổi ở nơi khác' })).toBeTruthy();
    expect(screen.getByText('Phải tải phiên bản mới')).toBeTruthy();
    expect(screen.queryByText('Version conflict')).toBeNull();
    expect(screen.queryByText('Phải tải version mới')).toBeNull();
  });

  it('localizes the parse confirmation dialog title and action', async () => {
    installApi([blockRow]);

    render(<AdminListeningSegments contentId="content-seg" requestedExerciseId={null} />);

    await screen.findByRole('heading', { name: 'Phân câu và khóa timestamp' });
    fireEvent.click(screen.getByRole('button', { name: 'Phân tách & ước tính timestamp' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Thay toàn bộ các câu hiện tại?')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Thay các câu' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Tiếp tục sửa' })).toBeTruthy();
    expect(screen.queryByText('Thay toàn bộ segments hiện tại?')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thay segments' })).toBeNull();
  });
});
