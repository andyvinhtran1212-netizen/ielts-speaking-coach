import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; };
});

const navMock = vi.hoisted(() => ({
  replace: vi.fn(),
  params: new URLSearchParams(''),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: navMock.replace }),
  useSearchParams: () => navMock.params,
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-awp-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminWritingPrompts } from '@/app/(authed-admin-writing-prompts)/admin/writing/prompts/admin-writing-prompts';

function makePrompt(index: number) {
  const isFirst = index === 0;
  return {
    id: `p-${index + 1}`,
    task_type: isFirst ? 'task1_academic' : 'task2',
    title: `Prompt ${index + 1}`,
    prompt_text: 'Discuss the topic in detail with enough characters for validation.',
    difficulty: 'intermediate',
    tags: isFirst ? ['energy', 'course:1'] : ['education'],
    created_by: 'admin-awp-1',
    is_active: true,
    exam_only: false,
    created_at: '2026-08-12T00:00:00Z',
    updated_at: '2026-08-13T00:00:00Z',
    prompt_image_url: isFirst ? 'https://cdn.local/chart.png' : null,
    prompt_image_public_id: isFirst ? 'prompts/chart.png' : null,
    prompt_image_analysis: isFirst
      ? {
          chart_type: 'bar',
          overview: 'Overall rise.',
          key_features: ['Feature 1'],
          notable_data: [{ label: '2020', value: '45', unit: '%' }],
          axes_or_categories: 'Years',
          grading_note: 'Check trend.',
        }
      : null,
    prompt_image_analysis_status: isFirst ? 'ready' : null,
    prompt_image_analysis_reviewed: false,
    prompt_image_analysis_model: isFirst ? 'vision' : null,
    prompt_image_analysis_public_id: isFirst ? 'prompts/chart.png' : null,
    prompt_image_analysis_error: null,
    prompt_image_analysis_at: isFirst ? '2026-08-13T00:00:00Z' : null,
  };
}

afterEach(() => {
  navMock.params = new URLSearchParams('');
  navMock.replace.mockReset();
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

function mountWith(prompts: ReturnType<typeof makePrompt>[]) {
  const get = vi.fn(async (url: string) => {
    if (url.includes('is_active=false')) return { prompts: [] };
    return { prompts };
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });
  return render(<AdminWritingPrompts />);
}

describe('K-D52-S076-WRITING-PROMPTS-LABELS — localized AdminWritingPrompts copy', () => {
  // The cap warning needs exactly 500 active rows (``capped`` is
  // ``rows.length === 500``). Only cheap text queries run on that DOM: a
  // document-wide label/role query over 500 cards took ~5.7 s of a 15 s
  // budget on one core and timed out on loaded CI runners (item 369).
  it('renders the capped warning when the active list holds 500 prompts', async () => {
    mountWith(Array.from({ length: 500 }, (_, index) => makePrompt(index)));

    expect(await screen.findByText('Cần duyệt đáp án')).toBeTruthy();
    expect(screen.getByText('Tìm kiếm trên trình duyệt chỉ áp dụng trên tập đang tải; hãy thu hẹp Task hoặc độ khó.')).toBeTruthy();
    expect(screen.queryByText(/Tìm kiếm phía client/)).toBeNull();
  }, 15_000);

  it('renders localized overview, lifecycle group, search placeholder, and upload help while preserving pinned strings', async () => {
    const { container } = mountWith([0, 1, 2].map(makePrompt));

    expect(await screen.findByText('Cần duyệt đáp án')).toBeTruthy();
    // Below the cap: no capped warning.
    expect(screen.queryByText('Tìm kiếm trên trình duyệt chỉ áp dụng trên tập đang tải; hãy thu hẹp Task hoặc độ khó.')).toBeNull();

    const controls = screen.getByRole('region', { name: 'Bộ lọc kho đề' });
    expect(controls).toBeTruthy();
    expect(within(controls).getByRole('group', { name: 'Trạng thái đề' })).toBeTruthy();
    expect(within(controls).getByPlaceholderText('Tiêu đề, nội dung hoặc thẻ…')).toBeTruthy();

    const firstCard = screen.getAllByRole('article')[0];
    expect(firstCard).toBeTruthy();
    expect(within(firstCard).getByRole('button', { name: 'Duyệt answer key' })).toBeTruthy();
    expect(within(firstCard).getByRole('button', { name: 'Sửa prompt' })).toBeTruthy();
    expect(screen.queryByText(/Cần xử lý answer key|Tìm kiếm phía client|Vòng đời prompt|nội dung hoặc tag…/)).toBeNull();

    const headerActions = screen.getByRole('banner');
    fireEvent.click(within(headerActions).getByRole('button', { name: 'Tạo đề' }));
    const taskSelect = await screen.findByLabelText('Loại bài');
    const dialog = taskSelect.closest('dialog, [role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    fireEvent.change(taskSelect, { target: { value: 'task1_academic' } });
    expect(within(dialog).getByText('PNG, JPG hoặc WebP · tối đa 5 MB. Tệp chỉ tải lên khi bạn bấm Lưu.')).toBeTruthy();
    expect(within(dialog).queryByText(/File chỉ upload/)).toBeNull();
  }, 15_000);

  it('#123 shows updated archive and restore copy keeping chart image and answer key intact', async () => {
    const activePrompt = makePrompt(0);
    const archivedPrompt = { ...makePrompt(1), id: 'p-arch', title: 'Archived Prompt', is_active: false };
    const get = vi.fn(async (url: string) => {
      if (url.includes('is_active=false')) return { prompts: [archivedPrompt] };
      return { prompts: [activePrompt] };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });
    render(<AdminWritingPrompts />);

    // Archive dialog copy
    await screen.findByText('Prompt 1');
    fireEvent.click(screen.getByRole('button', { name: 'Lưu trữ' }));
    expect(screen.getByText('Prompt ngừng xuất hiện trong thư viện giao bài. Bài đã giao vẫn giữ đủ đề và hình; khôi phục là dùng lại được ngay.')).toBeTruthy();
    expect(screen.queryByText(/khi khôi phục bạn cần gắn lại hình/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));

    // Restore dialog copy (mount directly on archived tab since router.replace is stubbed)
    cleanup();
    navMock.params = new URLSearchParams('status=archived');
    render(<AdminWritingPrompts />);
    await screen.findByText('Archived Prompt');
    fireEvent.click(screen.getByRole('button', { name: 'Khôi phục prompt' }));
    expect(screen.getByText('Prompt trở lại thư viện hoạt động, giữ nguyên hình và answer key. Đề lưu trữ trước khi có bản sửa này có thể đã mất hình; nếu không thấy hình trong trình sửa, hãy gắn lại.')).toBeTruthy();
    expect(screen.queryByText(/Nếu từng có hình, bạn cần tải hoặc gắn hình mới/)).toBeNull();
  }, 15_000);
});
