import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AdminVocabPilotMetrics } from '@/app/(authed-admin)/(vocab)/admin/vocab/pilot-metrics/admin-vocab-pilot-metrics';
import { metadata as pilotMetadata } from '@/app/(authed-admin)/(vocab)/admin/vocab/pilot-metrics/page';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const delayed = {
  eligible_unit_starts: 0,
  assessed_unit_starts: 0,
  attempts: 0,
  transfer_attempts: 0,
  followup_rate_percent: null,
  accuracy_percent: null,
  transfer_success_percent: null,
};

const makeMetrics = (withUnit = true) => ({
  period_days: 90,
  computed_at: '2026-12-08T00:00:00Z',
  cohort: { enabled_users: 12, learners_started: 6, unit_starts: 18 },
  runtime_flags: {
    vocab_units_read: true,
    vocab_unit_attempts_write: true,
    vocab_unit_recommendations: false,
    vocab_ai_scoring: false,
  },
  immediate: {
    eligible_unit_starts: 10,
    completed_unit_starts: 8,
    attempts: 20,
    completion_rate_percent: 80,
    accuracy_percent: 75,
  },
  day7: delayed,
  day28: delayed,
  recommendations: {
    created: 4,
    opened: 2,
    completed: 1,
    dismissed: 0,
    open_rate_percent: 50,
    completion_rate_percent: 25,
  },
  units: withUnit
    ? [{
      unit_slug: 'prefer-x-to-y',
      display_headword: 'prefer X to Y',
      started: 4,
      immediate_eligible: 4,
      immediate_completed: 3,
      day7_eligible: 2,
      day7_assessed: 1,
      day7_accuracy_percent: 80,
      day28_eligible: 1,
      day28_assessed: 0,
      day28_accuracy_percent: null,
    }]
    : [],
});

describe('K-D52-S076 AdminVocabPilotMetrics Vietnamese labels', () => {
  it('renders localized sections, table headers, definitions, and cohort dialog while preserving pinned selectors', async () => {
    const get = vi.fn().mockResolvedValue(makeMetrics(true));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(<AdminVocabPilotMetrics />);

    expect(await screen.findByRole('heading', { name: 'Kiểm tra lại khoảng ngày 7' })).toBeTruthy();
    expect(pilotMetadata.title).toBe('Đo lường thí điểm Từ vựng · Quản trị');
    expect(screen.getByText('Từ vựng tinh chọn · Thí điểm')).toBeTruthy();
    expect(screen.queryByText('Curated Vocab · Pilot')).toBeNull();
    expect(screen.getByRole('link', { name: '← Không gian Từ vựng' }).getAttribute('href')).toBe('/admin/vocab');
    expect(screen.getByText(/Ghi lượt làm/)).toBeTruthy();
    expect(screen.getByText(/Đề xuất học/)).toBeTruthy();
    expect(screen.getByText(/Chấm AI/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Kiểm tra ghi nhớ khoảng ngày 28' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Vòng đời đề xuất học' })).toBeTruthy();
    expect(screen.getByText('Speaking → Học từ vựng')).toBeTruthy();
    expect(screen.getByText('Chưa có nút bỏ qua ở bản V1')).toBeTruthy();
    expect(screen.getByText('Rà soát nội dung')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Theo bài học từ vựng' })).toBeTruthy();

    const table = screen.getByRole('table');
    for (const header of ['Bài học', 'Đã bắt đầu', 'Tức thời', 'Ngày 7', 'Ngày 28']) {
      expect(within(table).getByRole('columnheader', { name: header })).toBeTruthy();
    }
    expect(within(table).getByText('80% độ chính xác')).toBeTruthy();
    expect(within(table).getByText('Chưa đủ dữ liệu độ chính xác')).toBeTruthy();
    expect(screen.getByText('Hoàn tất bài học')).toBeTruthy();
    expect(screen.getByText('Đã thử đủ bài tập của đúng phiên bản')).toBeTruthy();
    expect(screen.getByText('Tỷ lệ hoàn tất')).toBeTruthy();
    expect(screen.getByText('20 lượt làm trong cửa sổ')).toBeTruthy();
    expect(screen.getAllByText('Có kiểm tra lại')).toHaveLength(2);
    expect(screen.getAllByText('Tỷ lệ kiểm tra lại')).toHaveLength(2);
    expect(screen.getAllByText('Độ chính xác')).toHaveLength(3);
    expect(screen.getAllByText('Tỷ lệ tự tạo câu đúng')).toHaveLength(2);
    expect(screen.getAllByText('0 lượt tự tạo câu')).toHaveLength(2);
    expect(screen.getByText('Đã hoàn tất bài học')).toBeTruthy();
    expect(screen.getAllByText('Chỉ cohort đã đi hết toàn bộ cửa sổ')).toHaveLength(2);
    expect(screen.getByText(/Giữ nguyên trạng thái chưa có số liệu/)).toBeTruthy();
    expect(screen.getByText(/Cập nhật số liệu lúc/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Quyền thí điểm từ vựng' })).toBeTruthy();

    // Pinned labels & selectors remain intact
    expect(screen.getByRole('region', { name: 'Rollout gates' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm vào pilot' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rút khỏi pilot' })).toBeTruthy();

    // Replaced English headers/hints do not leak
    for (const replaced of [
      'Có delayed check',
      'Hoàn tất unit',
      'Đã thử đủ task của version',
      'Follow-up rate',
      'Completion rate',
      'Accuracy',
      '20 attempts trong cửa sổ',
      'Productive transfer',
      '0 attempts tự tạo câu',
      'Đã hoàn tất unit',
      'Delayed check khoảng ngày 7',
      'Retention check khoảng ngày 28',
      'Recommendation lifecycle',
      'Content diagnosis',
      'Theo learning unit',
      'vocab_curated_enabled',
      'Chưa có UI dismiss trong V1',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }

    fireEvent.change(screen.getByLabelText('User ID'), { target: { value: '22222222-2222-4222-8222-222222222222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Thêm vào pilot' }));
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Thêm tài khoản vào thí điểm từ vựng?')).toBeTruthy();
    expect(within(dialog).getByText('Thêm vào cohort Vocab Curated')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Thêm vào pilot' })).toBeTruthy();
  });

  it('renders localized empty-units message when no unit starts exist', async () => {
    const get = vi.fn().mockResolvedValue(makeMetrics(false));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(<AdminVocabPilotMetrics />);

    expect(await screen.findByText('Chưa có lượt bắt đầu bài học trong khoảng đã chọn.')).toBeTruthy();
  });
});
