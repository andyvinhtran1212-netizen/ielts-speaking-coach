import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminListeningGist } from '@/app/(authed-admin-listening)/admin/listening/gist/admin-listening-gist';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const contentPayload = (transcript = 'Coastal lecture transcript.') => ({
  id: 'content-gist',
  title: 'Coastal Project',
  transcript,
  audio_duration_seconds: 42,
  audio_signed_url: 'https://audio.fixture/test.mp3',
  status: 'published',
  source_type: 'upload_mp3',
});

const blockRow = {
  id: 'exercise-1',
  content_id: 'content-gist',
  exercise_type: 'gist',
  order_num: 1,
  status: 'draft',
  updated_at: '2026-12-08T00:00:00Z',
  payload: {
    prompt_text: 'Main idea?',
    model_answer: 'It explains a coastal project.',
    rubric_keywords: ['coastal project'],
  },
};

describe('K-D52-S076 AdminListeningGist Vietnamese labels', () => {
  it('renders localized breadcrumb, hero, receipt, authoring sections, and aside while keeping pinned controls', async () => {
    sessionStorage.setItem(
      'alge-pending:admin-s076:content-gist',
      JSON.stringify({
        account: 'admin-s076',
        contentId: 'content-gist',
        startedAt: '2026-12-08T01:00:00Z',
        operation: {
          content_id: 'content-gist',
          exercise_type: 'gist',
          order_num: 1,
          status: 'draft',
          expected_updated_at: '2026-12-08T00:00:00Z',
          payload: {
            prompt_text: 'Unreconciled prompt?',
            model_answer: 'Unreconciled answer.',
            rubric_keywords: ['coastal'],
          },
        },
      }),
    );

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (url: string) => {
          if (url.startsWith('/admin/listening/content/')) return contentPayload();
          return { exercises: [blockRow] };
        }),
        postWith: vi.fn(),
      },
    });

    render(<AdminListeningGist contentId="content-gist" requestedExerciseId={null} />);

    expect(await screen.findByRole('heading', { name: 'Soạn rubric Gist có thể kiểm chứng' })).toBeTruthy();

    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(nav).getByRole('link', { name: 'Nội dung Listening' }).getAttribute('href')).toBe('/admin/listening');
    expect(screen.getByText('Listening · Soạn câu hỏi ý chính')).toBeTruthy();
    expect(screen.getByText('Nội dung gốc')).toBeTruthy();
    expect(screen.getByText('Khối câu hỏi')).toBeTruthy();
    expect(screen.getByText('Biên nhận chờ đối chiếu')).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Âm thanh và bản chép lời chuẩn' })).toBeTruthy();
    expect(screen.getByText('Mở bản chép lời chỉ đọc')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Câu hỏi và đáp án chuẩn' })).toBeTruthy();
    expect(screen.getByText('Chấm ngữ nghĩa AI · Haiku 4.5')).toBeTruthy();
    expect(screen.getByLabelText(/Đáp án mẫu chuẩn/)).toBeTruthy();
    expect(screen.getByText('3 · Từ khóa dự phòng')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Từ khóa chấm điểm' })).toBeTruthy();

    expect(screen.getByText('Định danh khối')).toBeTruthy();
    expect(screen.getByText('Mã bài tập')).toBeTruthy();
    expect(screen.getByText('Thứ tự')).toBeTruthy();
    expect(screen.getByText('Phiên bản')).toBeTruthy();
    expect(screen.getByText('Xuất bản')).toBeTruthy();

    // Pinned scoring truth & controls remain intact
    expect(screen.getByRole('button', { name: 'Đối chiếu canonical' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm từ khóa' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm Gist block' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu bản nháp' })).toBeTruthy();
    expect(screen.getByText(/giới hạn tối đa 60 điểm/)).toBeTruthy();
    expect(screen.getByText(/đạt khi điểm cuối cùng từ 80 trở lên/)).toBeTruthy();

    for (const replaced of [
      'Listening content',
      'Listening · Main idea authoring',
      'Content',
      'Block',
      'Pending receipt',
      'Audio và transcript canonical',
      'Mở transcript chỉ đọc',
      'Câu hỏi và ground truth',
      'AI semantic · Haiku 4.5',
      'Đáp án mẫu · ground truth',
      '3 · Neo fallback',
      'Từ khóa rubric',
      'Block identity',
      'Exercise ID',
      'Order',
      'Version',
      'Publication',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized empty transcript and fallback keywords hints while preserving expected_absent', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (url: string) => {
          if (url.startsWith('/admin/listening/content/')) return contentPayload('');
          return { exercises: [] };
        }),
        postWith: vi.fn(),
      },
    });

    render(<AdminListeningGist contentId="content-gist" requestedExerciseId={null} />);

    expect(await screen.findByText('Bài nghe chưa có bản chép lời.')).toBeTruthy();
    expect(screen.getByText('Chưa có từ khóa dự phòng')).toBeTruthy();
    expect(screen.getByText('expected_absent')).toBeTruthy();
    expect(screen.queryByText('Content chưa có transcript.')).toBeNull();
    expect(screen.queryByText('Chưa có từ khóa fallback')).toBeNull();
  });

  it('renders localized 409 conflict eyebrow without Version conflict', async () => {
    const postError = Object.assign(new Error('version conflict'), { status: 409 });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (url: string) => {
          if (url.startsWith('/admin/listening/content/')) return contentPayload();
          return { exercises: [blockRow] };
        }),
        postWith: vi.fn(async () => {
          throw postError;
        }),
      },
    });

    render(<AdminListeningGist contentId="content-gist" requestedExerciseId={null} />);

    const promptInput = await screen.findByLabelText(/Câu hỏi cho học viên/);
    fireEvent.change(promptInput, { target: { value: 'Updated main idea?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bản nháp' }));

    expect(await screen.findByText('Xung đột phiên bản')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Block đã đổi ở nơi khác' })).toBeTruthy();
    expect(screen.queryByText('Version conflict')).toBeNull();
  });
});
