import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminListeningAuditDetail } from '@/app/(authed-admin-listening)/admin/listening/audit-detail/admin-listening-audit-detail';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const liveIssue = {
  q_num: 1,
  dimension: 'audio',
  severity: 'error',
  source: 'structural',
  code: 'no_window',
  message: 'Thiếu window',
  resolved: false,
};

const savedIssue = {
  q_num: 1,
  dimension: 'solution',
  severity: 'error',
  source: 'llm',
  code: 'answer_in_script',
  message: 'Không thấy đáp án',
  resolved: false,
};

const detailPayload = {
  uuid: 'test-s076',
  test_id: 'ILR-AUD-076',
  title: 'Audit Detail Fixture',
  status: 'published',
  test_type: 'full',
  question_count: 1,
  section_count: 1,
  sections: [{
    section_num: 2,
    content_id: 'content-2',
    content_updated_at: '2026-12-08T00:00:00Z',
    audio_offset: 100,
    transcript: 'Transcript sample',
    questions: [{
      q_num: 1,
      exercise_id: 'ex-1',
      exercise_updated_at: '2026-12-08T01:00:00Z',
      template_kind: 'mcq_3option',
      prompt: 'Pick one.',
      options: [{ letter: 'A', text: 'One' }],
      answer: 'A',
      alternatives: ['one'],
      trap_mechanisms: ['contrast'],
      solution: 'Because A.',
      audio_window: { start: 101, end: 103, section: 'S2' },
    }],
  }],
  live: {
    issues: [liveIssue],
    health: { error_count: 1, warning_count: 0, status: 'has_issues' },
  },
  saved: {
    test_id: 'test-s076',
    status: 'has_issues',
    notes: 'Cần kiểm tra',
    auditor: 'admin-s076',
    audited_at: '2026-12-08T00:30:00Z',
    updated_at: '2026-12-08T00:30:00Z',
    issues: [savedIssue],
    health: { error_count: 1, warning_count: 0, status: 'has_issues' },
  },
};

describe('K-D52-S076 AdminListeningAuditDetail Vietnamese labels', () => {
  it('renders localized workspace, evidence boundary, triage, and editor labels while keeping pinned controls', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (url: string) => {
          if (url.endsWith('/audio/signed-urls')) {
            return { full: null, assembled: null, sections: [{ section_num: 2, signed_url: 'https://cdn.test/s2.mp3' }] };
          }
          return detailPayload;
        }),
        post: vi.fn(),
        patch: vi.fn(),
      },
    });

    render(<AdminListeningAuditDetail testId="test-s076" />);

    expect(await screen.findByRole('heading', { name: 'Audit Detail Fixture' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Kiểm tra chất lượng' }).getAttribute('href')).toBe('/admin/listening/audit');
    expect(screen.getByText('Listening · Không gian sửa chữa chuẩn')).toBeTruthy();
    expect(screen.getByText('1 lỗi · 0 cảnh báo live')).toBeTruthy();

    expect(screen.getByText('Ranh giới đối chiếu')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Kiểm tra trực tiếp và bản đã lưu không cùng thời điểm' })).toBeTruthy();
    expect(screen.getByText('Lỗi trực tiếp')).toBeTruthy();
    expect(screen.getByText('Cảnh báo trực tiếp')).toBeTruthy();
    expect(screen.getByText('Đã lưu chưa xử lý')).toBeTruthy();

    expect(screen.getByText('Kiểm tra toàn diện · thao tác có phí')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Chạy kiểm tra cấu trúc và AI' })).toBeTruthy();
    expect(screen.getByText('Người duyệt phân loại')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Kết luận trên kết quả kiểm tra đã lưu' })).toBeTruthy();
    expect(screen.getByText('Trình sửa trực tiếp')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Sửa theo từng phần, xác nhận sau khi đọc lại' })).toBeTruthy();

    expect(screen.getByText('Lỗi kiểm tra trực tiếp')).toBeTruthy();
    expect(screen.getByText('Lỗi từ bản kiểm tra đã lưu')).toBeTruthy();
    expect(screen.getByLabelText('Đáp án thay thế · mỗi dòng một giá trị')).toBeTruthy();
    expect(screen.getByLabelText('Điểm bắt đầu audio · giây (để cả hai trống nếu chưa đặt)')).toBeTruthy();
    expect(screen.getByLabelText('Điểm kết thúc audio · giây (để cả hai trống nếu chưa đặt)')).toBeTruthy();
    expect(screen.getByText('Mã phiên bản 2026-12-08T00:00:00Z')).toBeTruthy();
    expect(screen.getByText('Mã phiên bản 2026-12-08T01:00:00Z')).toBeTruthy();

    // Pinned selectors & buttons
    expect(screen.getByLabelText('Transcript canonical')).toBeTruthy();
    expect(screen.getByLabelText('Prompt')).toBeTruthy();
    expect(screen.getByLabelText(/Options · mỗi dòng/)).toBeTruthy();
    expect(screen.getByLabelText('Trap mechanisms · mỗi dòng một giá trị')).toBeTruthy();
    expect(screen.getByLabelText('Ghi chú người duyệt')).toBeTruthy();
    expect(screen.getByLabelText('Trạng thái')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu transcript' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu Câu 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chạy full audit' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu & đọc lại' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Section 2/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Nghe window/ })).toBeTruthy();

    // Replaced English strings do not leak
    for (const replaced of [
      'Quality audit',
      'Listening · Canonical repair workspace',
      '1 error · 0 warning live',
      'Evidence boundary',
      'Live error',
      'Live warning',
      'Saved chưa resolve',
      'Full audit · paid mutation',
      'Chạy structural + LLM',
      'Human triage',
      'Kết luận trên saved full audit',
      'In-place editor',
      'Live structural',
      'Saved full audit',
      'Alternatives · mỗi dòng một giá trị',
      'Window start · giây (để cả hai trống nếu chưa đặt)',
      'Window end · giây (để cả hai trống nếu chưa đặt)',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('localizes breadcrumb on unsupported audit view while preserving pinned warnings', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (url: string) => {
          if (url.endsWith('/audio/signed-urls')) {
            return { full: null, assembled: null, sections: [] };
          }
          throw Object.assign(new Error('unsupported'), {
            status: 409,
            detail: {
              code: 'unsupported_audit_contract',
              uuid: 'test-unsupported',
              test_id: 'ILR-UNS-1',
              message: 'Health chưa được xác minh.',
              saved: {
                test_id: 'test-unsupported',
                status: 'fixed',
                issues: [],
                health: { error_count: 1, warning_count: 0, status: 'has_issues' },
                audited_at: null,
              },
            },
          });
        }),
      },
    });

    render(<AdminListeningAuditDetail testId="test-unsupported" />);

    expect(await screen.findByRole('heading', { name: 'Health chưa được xác minh' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Kiểm tra chất lượng' }).getAttribute('href')).toBe('/admin/listening/audit');
    expect(screen.getByText('Full audit đã lưu · lịch sử')).toBeTruthy();
    expect(screen.getByText('Đã sửa')).toBeTruthy();
  });
});
