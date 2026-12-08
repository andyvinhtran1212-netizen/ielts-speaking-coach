import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-vocab-1', email: 'admin@example.com', role: 'admin' }),
}));

import { AdminVocabEditorial } from '@/app/(authed-admin)/(vocab)/admin/vocab/curated/admin-vocab-editorial';

const gate = {
  states: { language: 'approved', pedagogy: 'pending', assessment: 'changes_requested' },
  pending_review_types: ['pedagogy', 'assessment'],
  has_distinct_reviewers: false,
  reviews_ready: false,
};

const baseTask = {
  id: 'task-1',
  version_id: 'version-1',
  sequence: 1,
  task_type: 'meaning_recall',
  dimension: 'meaning_recall',
  prompt: 'Chọn nghĩa đúng',
  options: [],
  answer_key: { accepted: ['a'] },
  explanation_vi: 'Giải thích',
  status: 'active',
};

const v2 = {
  id: 'version-2',
  version_number: 2,
  status: 'draft',
  content: { title_vi: 'Tác động tới', usage_vi: 'Ví dụ' },
  sources: [],
  tasks: [baseTask],
  reviews: [
    { id: 'rev-1', version_id: 'version-2', reviewer_id: 'r1', review_type: 'language', decision: 'approved', notes: 'Đạt', updated_at: '2026-12-08T03:00:00Z' },
  ],
  review_gate: gate,
};

const unit = {
  id: 'unit-1',
  unit_slug: 'have-an-impact-on',
  display_headword: 'have an impact on',
  unit_type: 'learning_unit',
  target_level: 'B1',
  status: 'draft',
  current_published_version_id: null,
  versions: [
    { id: 'version-2', unit_id: 'unit-1', version_number: 2, status: 'draft', task_count: 1, dimensions: ['meaning_recall'], review_count: 1, review_gate: gate },
  ],
};

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

describe('K-D52-S076: AdminVocabEditorial localizes UI chrome while keeping canonical values and contracts', () => {
  it('renders Vietnamese labels for hero, filters, unit states, review form, history, and footer actions', async () => {
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/admin/vocabulary/editorial/units?')) {
        return { items: [unit], total: 1, offset: 0, limit: 100 };
      }
      if (url === '/admin/vocabulary/editorial/units/unit-1') {
        return {
          unit,
          versions: [v2],
          events: [{ id: 'ev-1', action: 'publish', version_id: 'version-2', created_at: '2026-12-08T03:05:00Z', actor_id: 'admin-1' }],
          events_total: 1,
          events_has_more: false,
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post: vi.fn() } });

    const { container } = render(<AdminVocabEditorial />);
    expect(await screen.findByText('Biên tập học liệu từ vựng')).toBeTruthy();

    expect(screen.getByText('Vận hành nội dung biên soạn')).toBeTruthy();
    expect(screen.getByText('1 unit toàn catalog')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Danh sách unit học tập' })).toBeTruthy();

    const statusSelect = screen.getByLabelText('Trạng thái unit') as HTMLSelectElement;
    const statusOptions = within(statusSelect).getAllByRole('option') as HTMLOptionElement[];
    expect(statusOptions.map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Tất cả'],
      ['draft', 'Nháp'],
      ['published', 'Đã đăng'],
      ['archived', 'Đã lưu trữ'],
    ]);

    expect(screen.getByLabelText('Hộp chờ duyệt')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Kiểm tra điều kiện xuất bản' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xuất bản phiên bản' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reviews' }));
    expect(screen.getByText('Gửi đánh giá')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Duyệt' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    expect(screen.getByRole('heading', { level: 3, name: 'Lịch sử xuất bản' })).toBeTruthy();
    expect(screen.getByText('Xuất bản')).toBeTruthy();

    const text = container.textContent || '';
    for (const forbidden of [
      'Curated content operations',
      'Learning-unit editorial',
      'Unit status',
      'Reviewer inbox',
      'Learning units',
      'Submit review',
      'Publication events',
      'Validate content gate',
      'Publish version',
    ]) {
      expect(text).not.toContain(forbidden);
    }
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
});
