import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminMockCorrections } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/corrections/admin-mock-corrections';

const PERFORMANCE_PAYLOAD = {
  summary: {
    accuracy: 0.75,
    correct_items: 3,
    scored_items: 4,
    average_confidence: 4.2,
    high_confidence_errors: 1,
    revision_rate: 0.25,
    revised_items: 1,
    correction_completion_rate: 0.5,
    correction_output_items: 1,
    wrong_items: 2,
    correction_funnel: {
      result_seen: 4,
      evidence_attempted: 3,
      location_hint_seen: 2,
      decisive_hint_seen: 2,
      full_explanation_seen: 1,
      correction_output_submitted: 1,
      correction_verified: 1,
      transfer_passed: 0,
    },
  },
  items: [
    {
      id: 'item-1',
      skill: 'reading',
      question_number: 7,
      object_id: null,
      is_correct: false,
      post_test_confidence: 5,
      revision_count: 1,
      pre_reveal_self_attribution: ['SA_GUESSED', 'SA_COULD_NOT_LOCATE'],
      correction_state: 'MASTERED',
    },
    {
      id: 'item-2',
      skill: 'listening',
      question_number: 12,
      object_id: 'obj-12',
      is_correct: false,
      post_test_confidence: 3,
      revision_count: 0,
      pre_reveal_self_attribution: [],
      correction_state: 'CORRECTION_OUTPUT_SUBMITTED',
    },
    {
      id: 'item-3',
      skill: 'reading',
      question_number: 14,
      object_id: 'obj-14',
      is_correct: true,
      post_test_confidence: 4,
      revision_count: 0,
      pre_reveal_self_attribution: [],
      correction_state: 'RETEST_SCHEDULED',
    },
  ],
};

const HEALTH_PAYLOAD = {
  object_count: 2880,
  versions: {
    v1: {
      current_count: 2800,
      object_count: 2880,
      unbound_internal_qa: 12,
      rights_blocked: 5,
      editorial_blocked: 3,
      serving_blocked: 2,
    },
  },
};

const TIMELINE_PAYLOAD = {
  item: { id: 'item-1' },
  correction: { state: 'MASTERED' },
  content: { rights_status: null, editorial_status: null },
  events: [
    {
      event_id: 'ev-1',
      sequence_no: 1,
      event_name: 'correction_output_submitted',
      server_received_at: '2026-12-08T04:00:00Z',
      payload: { ok: true },
    },
  ],
  events_truncated: false,
};

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.includes('/performance')) return PERFORMANCE_PAYLOAD;
        if (url.includes('/content-health')) return HEALTH_PAYLOAD;
        if (url.includes('/timeline')) return TIMELINE_PAYLOAD;
        return null;
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('renders Vietnamese QA labels without leaking internal English jargon across dashboard, funnel, table, and timeline', async () => {
  const { container } = render(<AdminMockCorrections />);
  expect(await screen.findByText('Hiệu quả làm bài và luồng sửa lỗi')).toBeTruthy();

  expect(screen.getByText('Chữa bài thi thử · Kiểm tra nội dung')).toBeTruthy();
  expect(screen.getByText('12 chưa gắn đề · 5 khoá bản quyền · 3 khoá biên tập · 2 tạm ẩn hiển thị')).toBeTruthy();
  expect(screen.getByText('Độ chính xác')).toBeTruthy();
  expect(screen.getByText('Tự tin cao nhưng sai')).toBeTruthy();
  expect(screen.getByText('Tỉ lệ đổi đáp án')).toBeTruthy();
  expect(screen.getByText('Hoàn thành sửa lỗi')).toBeTruthy();
  expect(screen.getByText('Phễu sửa lỗi')).toBeTruthy();

  expect(screen.getByText('Đã vững')).toBeTruthy();
  expect(screen.getAllByText('Đã nộp bài sửa').length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText('Đã hẹn làm lại')).toBeTruthy();
  expect(screen.getByText('Đoán, Không tìm thấy vị trí thông tin')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /Reading · Câu 7/ }));
  expect(await screen.findByText('Chưa có nội dung · Chưa có trạng thái biên tập')).toBeTruthy();
  expect(screen.getByText('1. Đã nộp bài sửa')).toBeTruthy();

  const text = container.textContent || '';
  for (const forbidden of [
    'Internal QA',
    'Performance & correction funnel',
    'unbound QA',
    'rights blocked',
    'editorial blocked',
    'serving blocked',
    'Accuracy',
    'High-confidence wrong',
    'Revision rate',
    'Correction output',
    'Correction funnel',
    'Mastered',
    'correction output',
    'retest',
    'no content · no editorial state',
    'CORRECTION_OUTPUT_SUBMITTED',
    'RETEST_SCHEDULED',
    'correction_output_submitted',
    'SA_',
  ]) {
    expect(text).not.toContain(forbidden);
  }
});

it('localizes pending review content statuses and falls back safely on unknown enum values', async () => {
  const getMock = (window as any).api.get as ReturnType<typeof vi.fn>;
  getMock.mockImplementation(async (url: string) => {
    if (url.includes('/performance')) {
      return {
        ...PERFORMANCE_PAYLOAD,
        summary: {
          ...PERFORMANCE_PAYLOAD.summary,
          correction_funnel: { unknown_step_key: 2 },
        },
        items: [
          {
            id: 'item-unk',
            skill: 'reading',
            question_number: 9,
            object_id: 'obj-9',
            is_correct: false,
            post_test_confidence: 2,
            revision_count: 0,
            pre_reveal_self_attribution: ['SA_FUTURE_CODE'],
            correction_state: 'UNKNOWN_FUTURE_STATE',
          },
        ],
      };
    }
    if (url.includes('/content-health')) return HEALTH_PAYLOAD;
    if (url.includes('/timeline')) {
      return {
        item: { id: 'item-unk' },
        correction: { state: 'UNKNOWN_TIMELINE_STATE' },
        content: {
          rights_status: 'BLOCKED_PENDING_RIGHTS_REVIEW',
          editorial_status: 'GENERATED_REQUIRES_EDITORIAL_REVIEW',
        },
        events: [
          {
            event_id: 'ev-2',
            sequence_no: 1,
            event_name: 'unknown_future_event',
            server_received_at: '2026-12-08T04:05:00Z',
            payload: {},
          },
        ],
        events_truncated: false,
      };
    }
    return null;
  });

  const { container } = render(<AdminMockCorrections />);
  expect(await screen.findByText('Lý do khác')).toBeTruthy();
  expect(screen.getByText('Bước khác')).toBeTruthy();
  expect(screen.getByText('Đang cập nhật').getAttribute('title')).toBe('UNKNOWN_FUTURE_STATE');

  fireEvent.click(screen.getByRole('button', { name: /Reading · Câu 9/ }));
  expect(await screen.findByText('Chờ duyệt bản quyền · Chờ duyệt biên tập')).toBeTruthy();
  expect(screen.getByText('1. Thao tác khác')).toBeTruthy();

  const text = container.textContent || '';
  for (const raw of [
    'SA_FUTURE_CODE',
    'UNKNOWN_FUTURE_STATE',
    'UNKNOWN_TIMELINE_STATE',
    'unknown_step_key',
    'unknown_future_event',
    'BLOCKED_PENDING_RIGHTS_REVIEW',
    'GENERATED_REQUIRES_EDITORIAL_REVIEW',
  ]) {
    expect(text).not.toContain(raw);
  }
});

it('shows localized malformed-summary error without backend jargon (#138)', async () => {
  const getMock = (window as any).api.get as ReturnType<typeof vi.fn>;
  getMock.mockImplementation(async (url: string) => {
    if (url.includes('/performance')) return { bad: true };
    if (url.includes('/content-health')) return { bad: true };
    return null;
  });

  render(<AdminMockCorrections />);
  expect(await screen.findByText('Dữ liệu tổng hợp sửa lỗi sai định dạng hệ thống.')).toBeTruthy();
  expect(screen.queryByText(/sai định dạng backend/)).toBeNull();
});
