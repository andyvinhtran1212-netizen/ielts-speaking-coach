import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

import { AdminVocabD1Curation } from '@/app/(authed-admin)/(vocab)/admin/vocab/d1-curation/admin-vocab-d1-curation';

afterEach(() => {
  cleanup();
  nav.searchParams = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const makeRow = (patch: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000301',
  user_id: '00000000-0000-4000-8000-000000000101',
  vocabulary_id: '00000000-0000-4000-8000-000000000201',
  context_sentence: 'We need to mitigate the risk.',
  target_answer: 'mitigate',
  acceptable_variants: ['mitigate'],
  hint: 'reduce harm',
  source_evidence_substring: 'mitigate',
  generated_by: 'fallback_evidence',
  generated_at: '2026-12-08T00:00:00Z',
  is_active: true,
  attempt_count: 4,
  last_used_at: '2026-12-08T01:00:00Z',
  created_at: '2026-12-08T00:00:00Z',
  headword: 'mitigate',
  ...patch,
});

const installApi = (items: unknown[]) => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => ({ items, total: items.length, offset: 0, limit: 50 })),
      patch: vi.fn(async () => ({ ok: true, id: '00000000-0000-4000-8000-000000000301', updated_fields: ['is_active'] })),
      delete: vi.fn(),
    },
  });
};

describe('K-D52-S076 AdminVocabD1Curation Vietnamese labels', () => {
  it('renders localized link, filter options, table headers/data-labels, inline edit and archive dialog while keeping pinned controls', async () => {
    installApi([makeRow()]);

    const { container } = render(<AdminVocabD1Curation />);

    expect(await screen.findByText('mitigate', { selector: 'strong.avv-target' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'D1 Curation' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Không gian từ vựng' }).getAttribute('href')).toBe('/admin/vocab');

    // Pinned filter controls + localized options
    const sourceSelect = screen.getByLabelText('Source');
    expect(within(sourceSelect).getByRole('option', { name: 'Dữ liệu dự phòng cần xem' })).toBeTruthy();
    expect(within(sourceSelect).queryByRole('option', { name: 'Fallback cần xem' })).toBeNull();
    const statusSelect = screen.getByLabelText('Trạng thái');
    expect(within(statusSelect).getByRole('option', { name: 'Đang hoạt động' })).toBeTruthy();
    expect(within(statusSelect).getByRole('option', { name: 'Đã lưu trữ' })).toBeTruthy();
    expect(within(statusSelect).queryByRole('option', { name: 'Active' })).toBeNull();
    expect(within(statusSelect).queryByRole('option', { name: 'Archived' })).toBeNull();
    expect(screen.getByLabelText('User ID')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tìm kiếm' })).toBeTruthy();

    const table = container.querySelector('.avv-d1-table') as HTMLElement;
    expect(within(table).getByRole('columnheader', { name: 'Từ / ngữ cảnh' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Nguồn' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Số lượt làm' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Ngày tạo' })).toBeTruthy();
    expect(container.querySelector('td[data-label="Từ / ngữ cảnh"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Nguồn"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Số lượt làm"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Ngày tạo"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Từ / context"]')).toBeNull();
    expect(container.querySelector('td[data-label="Source"]')).toBeNull();
    expect(container.querySelector('td[data-label="Attempts"]')).toBeNull();
    expect(container.querySelector('td[data-label="Created"]')).toBeNull();

    expect(within(table).getByText('Học viên 00000000-0000-4000-8000-000000000101')).toBeTruthy();
    expect(within(table).getByText('Gợi ý: reduce harm')).toBeTruthy();
    expect(within(table).getByText('dự phòng')).toBeTruthy();
    expect(within(table).getByText('đang hoạt động')).toBeTruthy();

    // Open inline edit: localized fields + pinned Target answer
    fireEvent.click(within(table).getByRole('button', { name: 'Sửa' }));
    expect(screen.getByLabelText('Câu ngữ cảnh')).toBeTruthy();
    expect(screen.getByLabelText('Target answer')).toBeTruthy();
    expect(screen.getByLabelText('Gợi ý')).toBeTruthy();
    expect(screen.getByText('Mã từ vựng')).toBeTruthy();
    expect(screen.getByText('Thời gian sinh')).toBeTruthy();
    expect(screen.queryByText('Vocab ID')).toBeNull();
    expect(screen.queryByText('Generated')).toBeNull();

    // Open archive dialog
    fireEvent.click(within(table).getByRole('button', { name: 'Archive' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive câu hỏi D1?' });
    expect(within(dialog).getByText('Xóa mềm')).toBeTruthy();
    expect(within(dialog).getByText(/Lịch sử làm bài vẫn được giữ/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Archive' })).toBeTruthy();
    expect(within(dialog).queryByText('Soft delete')).toBeNull();

    for (const replaced of [
      '← Vocabulary workspace',
      'Từ / context',
      'Attempts',
      'Created',
      'Context sentence',
      'Hint',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized archived status and restore action for inactive rows', async () => {
    installApi([makeRow({ is_active: false, generated_by: 'haiku' })]);

    render(<AdminVocabD1Curation />);

    expect(await screen.findByText('đã lưu trữ')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Khôi phục' })).toBeTruthy();
    expect(screen.queryByText('archived')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  });

  it('says the word name could not be read, not that the word is gone (849)', async () => {
    installApi([
      makeRow({ headword: null, headword_lookup_failed: true }),
      makeRow({ id: '00000000-0000-4000-8000-000000000302', headword: '', headword_lookup_failed: false }),
    ]);
    render(<AdminVocabD1Curation />);
    expect(await screen.findByText('Chưa đọc được tên từ')).toBeTruthy();
    expect(screen.getByText('—', { selector: 'strong' })).toBeTruthy();
  });
});
