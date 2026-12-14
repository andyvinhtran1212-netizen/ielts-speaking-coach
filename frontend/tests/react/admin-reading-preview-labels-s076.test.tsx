import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminReadingPreview } from '@/app/(authed-admin-reading-preview)/admin/reading/preview/admin-reading-preview';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('test_id=labels-preview') }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));

const paper = () => ({
  id: 'paper-1', test_id: 'labels-preview', title: 'Labels preview', module: 'academic', status: 'draft',
  passage_count: 1, total_questions: 2, time_limit_minutes: 60,
  passages: [{
    id: 'p1', passage_order: 1, slug: 'passage-one', title: 'Passage one', body_markdown: 'Body', word_count: 500,
    img_prompts: [{ id: 'IMG-Q1-2', type: 'diagram', qrange: '1–2', prompt: 'Draw a simple diagram.' }],
  }],
  questions: [
    {
      id: 'q1', q_num: 1, passage_id: 'p1', passage_order: 1, question_type: 'diagram_label_completion', prompt: 'Label it.',
      payload: {
        template: {
          summary_text: 'Summary {{1}}', choose: 2, paragraph_labels: ['A', 'B'],
          image_storage_path: 'tests/labels/q1.png', image_source: 'admin_upload', custom_flag: true,
        },
      },
      answer: { answer: 'tree', alternatives: [] }, explanation: 'Look left',
    },
    {
      id: 'q2', q_num: 2, passage_id: 'p1', passage_order: 1, question_type: 'short_answer', prompt: 'Name it.',
      payload: {}, answer: { answer: 'root' }, explanation: null,
    },
  ],
});

let get: ReturnType<typeof vi.fn>;
beforeEach(() => {
  window.history.replaceState(null, '', '/admin/reading/preview?test_id=labels-preview');
  get = vi.fn().mockResolvedValue(paper());
  Object.defineProperty(window, 'api', { configurable: true, value: { get, patch: vi.fn(), post: vi.fn() } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (value: string) => value });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('AdminReadingPreview Vietnamese labels (S076)', () => {
  it('localizes hero eyebrow, metrics, inspector eyebrow and parsed-template labels while keeping pinned controls', async () => {
    const view = render(<AdminReadingPreview />);
    await screen.findByRole('heading', { name: 'Labels preview', level: 1 });

    expect(screen.getByText('Reading · Kiểm định đề thi')).toBeTruthy();
    const metrics = within(screen.getByRole('region', { name: 'Tổng quan đề' }));
    for (const label of ['Bài đọc', 'Câu hỏi', 'Thời lượng', 'Trạng thái', 'Vấn đề kiểm định']) {
      expect(metrics.getByText(label)).toBeTruthy();
    }
    expect(screen.getByText('Soát từng câu hỏi')).toBeTruthy();

    const q1 = within(view.container.querySelector('#q1') as HTMLElement);
    expect(q1.getByText('Mẫu đã phân tích')).toBeTruthy();
    for (const label of ['Số lựa chọn', 'Nhãn đoạn văn', 'Đường dẫn ảnh', 'Dữ liệu bổ sung']) {
      expect(q1.getByText(label)).toBeTruthy();
    }
    expect(q1.getByRole('button', { name: 'Sao chép prompt' })).toBeTruthy();

    // Pinned strings that verify-admin-reading-preview-flow.mjs relies on stay intact.
    expect(screen.getByRole('link', { name: 'Về thư viện' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Xem như học viên ↗' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Làm mới' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa ảnh' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Passage 1/ })).toBeTruthy();

    for (const stale of [
      'Reading · Paper QA', 'Passages', 'Questions', 'QA issues', 'Question inspector', 'Template đã parse',
      'Choose', 'Paragraph labels', 'Image path', 'Extras', 'Copy prompt',
    ]) {
      expect(screen.queryByText(stale)).toBeNull();
    }
  });
});
