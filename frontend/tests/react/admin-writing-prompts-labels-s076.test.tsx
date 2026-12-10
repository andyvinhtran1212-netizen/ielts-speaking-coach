import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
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
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-WRITING-PROMPTS-LABELS — localized AdminWritingPrompts copy', () => {
  it('renders localized overview, capped warning, lifecycle group, search placeholder, and upload help while preserving pinned strings', async () => {
    const prompts500 = Array.from({ length: 500 }, (_, index) => makePrompt(index));
    const get = vi.fn(async (url: string) => {
      if (url.includes('is_active=false')) return { prompts: [] };
      return { prompts: prompts500 };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    const { container } = render(<AdminWritingPrompts />);

    expect(await screen.findByText('Cần duyệt đáp án')).toBeTruthy();
    expect(screen.getByText('Tìm kiếm trên trình duyệt chỉ áp dụng trên tập đang tải; hãy thu hẹp Task hoặc độ khó.')).toBeTruthy();

    const controls = container.querySelector('.awp-controls') as HTMLElement;
    expect(controls).toBeTruthy();
    expect(within(controls).getByRole('group', { name: 'Trạng thái đề' })).toBeTruthy();
    expect(within(controls).getByPlaceholderText('Tiêu đề, nội dung hoặc thẻ…')).toBeTruthy();

    const firstCard = container.querySelector('.awp-card') as HTMLElement;
    expect(firstCard).toBeTruthy();
    expect(within(firstCard).getByRole('button', { name: 'Duyệt answer key' })).toBeTruthy();
    expect(within(firstCard).getByRole('button', { name: 'Sửa prompt' })).toBeTruthy();
    expect(screen.queryByText(/Cần xử lý answer key|Tìm kiếm phía client|Vòng đời prompt|nội dung hoặc tag…/)).toBeNull();

    const headerActions = container.querySelector('.awp-header__actions') as HTMLElement;
    fireEvent.click(within(headerActions).getByRole('button', { name: 'Tạo đề' }));
    const taskSelect = await screen.findByLabelText('Loại bài');
    const dialog = taskSelect.closest('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    fireEvent.change(taskSelect, { target: { value: 'task1_academic' } });
    expect(within(dialog).getByText('PNG, JPG hoặc WebP · tối đa 5 MB. Tệp chỉ tải lên khi bạn bấm Lưu.')).toBeTruthy();
    expect(within(dialog).queryByText(/File chỉ upload/)).toBeNull();
  }, 15_000);
});
