import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-vocab-1', email: 'admin@example.com', role: 'admin' }),
}));

import { AdminVocabEditorial } from '@/app/(authed-admin)/(vocab)/admin/vocab/curated/admin-vocab-editorial';
import { metadata as curatedMetadata } from '@/app/(authed-admin)/(vocab)/admin/vocab/curated/page';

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
    expect(curatedMetadata.title).toBe('Biên tập học liệu Từ vựng · Quản trị');
    expect(screen.getByRole('link', { name: '← Không gian Từ vựng' }).getAttribute('href')).toBe('/admin/vocab');

    expect(screen.getByText('Vận hành nội dung biên soạn')).toBeTruthy();
    expect(screen.getByText('1 unit toàn catalog')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Danh sách unit học tập' })).toBeTruthy();

    const statusSelect = screen.getByLabelText('Trạng thái unit') as HTMLSelectElement;
    const statusOptions = within(statusSelect).getAllByRole('option') as HTMLOptionElement[];
    expect(statusOptions.map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Tất cả'],
      ['draft', 'Nháp'],
      ['published', 'Đã xuất bản'],
      ['archived', 'Đã lưu trữ'],
    ]);

    expect(screen.getByLabelText('Hộp chờ duyệt')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Kiểm tra điều kiện xuất bản' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xuất bản phiên bản' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reviews' }));
    expect(screen.getByText('Gửi đánh giá')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Duyệt' })).toBeTruthy();
    expect(screen.queryByText('Submit review')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    const historySection = container.querySelector('.avv-editorial-history') as HTMLElement;
    expect(historySection).toBeTruthy();
    expect(within(historySection).getByRole('heading', { level: 3, name: 'Lịch sử xuất bản' })).toBeTruthy();
    expect(within(historySection).getByText('Xuất bản')).toBeTruthy();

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
      'Đã đăng',
    ]) {
      expect(text).not.toContain(forbidden);
    }
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('localizes validate/publish notices and rollback confirmation flow without English jargon', async () => {
    const readyGate = {
      states: { language: 'approved', pedagogy: 'approved', assessment: 'approved' },
      pending_review_types: [],
      has_distinct_reviewers: true,
      reviews_ready: true,
    };
    const v1Published = {
      id: 'version-1',
      version_number: 1,
      status: 'published',
      content: { title_vi: 'Cũ', usage_vi: 'Ví dụ' },
      sources: [],
      tasks: [baseTask],
      reviews: [],
      review_gate: readyGate,
    };
    const v2Ready = {
      ...v2,
      status: 'in_review',
      review_gate: readyGate,
    };
    const multiUnit = {
      ...unit,
      status: 'published',
      current_published_version_id: 'version-3',
      versions: [
        { id: 'version-2', unit_id: 'unit-1', version_number: 2, status: 'in_review', task_count: 1, dimensions: ['meaning_recall'], review_count: 3, review_gate: readyGate },
        { id: 'version-1', unit_id: 'unit-1', version_number: 1, status: 'published', task_count: 1, dimensions: ['meaning_recall'], review_count: 3, review_gate: readyGate },
      ],
    };
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/admin/vocabulary/editorial/units?')) {
        return { items: [multiUnit], total: 1, offset: 0, limit: 100 };
      }
      if (url === '/admin/vocabulary/editorial/units/unit-1') {
        return { unit: multiUnit, versions: [v2Ready, v1Published], events: [], events_total: 0, events_has_more: false };
      }
      return {};
    });
    const post = vi.fn(async (url: string) => {
      if (url.endsWith('/validate')) return { version_id: 'version-2', valid: true, errors: [] };
      return { ok: true };
    });
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

    const { container } = render(<AdminVocabEditorial />);
    expect(await screen.findByText('Biên tập học liệu từ vựng')).toBeTruthy();
    expect(curatedMetadata.title).toBe('Biên tập học liệu Từ vựng · Quản trị');
    expect(screen.getByRole('link', { name: '← Không gian Từ vựng' }).getAttribute('href')).toBe('/admin/vocab');

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra điều kiện xuất bản' }));
    expect(await screen.findByText('Điều kiện xuất bản hợp lệ; vẫn cần đủ ba reviewer độc lập.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xuất bản phiên bản' }));
    expect(await screen.findByText('Đã xuất bản phiên bản 2 và xác nhận lại từ máy chủ.')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: 'Version' }), { target: { value: 'version-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Khôi phục về v1' }));
    expect(screen.getAllByText('Xác nhận khôi phục')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Xác nhận khôi phục' })).toBeTruthy();
    expect(container.textContent).not.toContain('Xác nhận rollback');
    expect(container.textContent).not.toContain('Content gate');

    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận khôi phục' }));
    expect(await screen.findByText('Đã khôi phục về phiên bản 1 và xác nhận lại phiên bản hiện hành.')).toBeTruthy();
  });

  it('renders rollback failure inside the open confirmation dialog', async () => {
    const readyGate = {
      states: { language: 'approved', pedagogy: 'approved', assessment: 'approved' },
      pending_review_types: [],
      has_distinct_reviewers: true,
      reviews_ready: true,
    };
    const v1Published = {
      id: 'version-1',
      version_number: 1,
      status: 'published',
      content: { title_vi: 'Cũ', usage_vi: 'Ví dụ' },
      sources: [],
      tasks: [baseTask],
      reviews: [],
      review_gate: readyGate,
    };
    const multiUnit = {
      ...unit,
      status: 'published',
      current_published_version_id: 'version-3',
      versions: [
        { id: 'version-1', unit_id: 'unit-1', version_number: 1, status: 'published', task_count: 1, dimensions: ['meaning_recall'], review_count: 3, review_gate: readyGate },
      ],
    };
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/admin/vocabulary/editorial/units?')) {
        return { items: [multiUnit], total: 1, offset: 0, limit: 100 };
      }
      if (url === '/admin/vocabulary/editorial/units/unit-1') {
        return { unit: multiUnit, versions: [v1Published], events: [], events_total: 0, events_has_more: false };
      }
      return {};
    });
    const post = vi.fn(async () => { throw new Error('500 rollback failed'); });
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get, post } });

    render(<AdminVocabEditorial />);
    expect(await screen.findByText('Biên tập học liệu từ vựng')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Khôi phục về v1' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận khôi phục' }));

    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByText(/Không khôi phục được unit: 500 rollback failed/)).toBeTruthy();
  });
});
