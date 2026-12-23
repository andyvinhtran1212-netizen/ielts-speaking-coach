import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminSpeakingSessions } from '@/app/(authed-admin)/(speaking-sessions)/admin/speaking/sessions/admin-speaking-sessions';

const mockState = vi.hoisted(() => ({
  getSessions: vi.fn(),
  getDetail: vi.fn(),
  replace: vi.fn(),
  params: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockState.replace }),
  useSearchParams: () => mockState.params,
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('@/lib/admin-speaking-sessions-api', () => ({
  getAdminSpeakingSessions: (query: URLSearchParams) => mockState.getSessions(query),
  getAdminSpeakingSessionDetail: (id: string) => mockState.getDetail(id),
  rebuildAdminSpeakingSummary: vi.fn(),
  regradeAdminSpeakingResponse: vi.fn(),
  regradeAdminSpeakingSession: vi.fn(),
}));

beforeEach(() => {
  // jsdom 26 has no HTMLDialogElement.showModal/close (AdminV2Dialog uses native <dialog>).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  mockState.params = new URLSearchParams();
  mockState.replace.mockReset();
  mockState.getDetail.mockReset();
  mockState.getSessions.mockReset().mockResolvedValue([
    {
      id: 'sess-1111-2222',
      user_id: 'user-99',
      user_email: null,
      user_lookup_failed: true,
      mode: 'practice',
      topic: 'Travel',
      overall_band: 6.5,
      status: 'completed',
      started_at: '2026-12-01T08:00:00Z',
    },
  ]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('K-D52-S076 renders Vietnamese eyebrow, ledger header, and lookup error label while preserving Sessions & grading H1', async () => {
  const { container } = render(<AdminSpeakingSessions />);

  expect(await screen.findByRole('heading', { level: 1, name: 'Sessions & grading' })).toBeTruthy();
  expect(screen.getByText('Speaking · Kiểm định chất lượng')).toBeTruthy();
  expect(screen.getByText('Danh sách phiên luyện nói')).toBeTruthy();
  expect(await screen.findByText('Tra cứu lỗi')).toBeTruthy();

  const text = container.textContent ?? '';
  expect(text).not.toContain('Speaking · Quality assurance');
  expect(text).not.toContain('Canonical session ledger');
  expect(text).not.toContain('lookup lỗi');
});

it('#111 labels expired in_progress sessions as "Bỏ dở" with VN expiry title while keeping active and unknown as "Đang làm"', async () => {
  const expiredIso = '2026-12-01T08:00:00Z';
  const expectedVnTime = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(new Date(expiredIso));
  mockState.getSessions.mockResolvedValueOnce([
    {
      id: 'sess-expired',
      user_id: 'u1',
      user_email: 'expired@test.local',
      user_lookup_failed: false,
      mode: 'practice',
      topic: 'Travel',
      status: 'in_progress',
      started_at: '2026-11-30T08:00:00Z',
      resume_expires_at: expiredIso,
      resume_active: false,
    },
    {
      id: 'sess-active',
      user_id: 'u2',
      user_email: 'active@test.local',
      user_lookup_failed: false,
      mode: 'practice',
      topic: 'Home',
      status: 'in_progress',
      started_at: '2026-12-12T08:00:00Z',
      resume_expires_at: '2026-12-13T08:00:00Z',
      resume_active: true,
    },
    {
      id: 'sess-unknown',
      user_id: 'u3',
      user_email: 'unknown@test.local',
      user_lookup_failed: false,
      mode: 'practice',
      topic: 'Work',
      status: 'in_progress',
      started_at: '2026-12-12T08:00:00Z',
    },
  ]);

  render(<AdminSpeakingSessions />);

  const abandonedPill = await screen.findByText('Bỏ dở');
  expect(abandonedPill.className).toContain('is-archived');
  expect(abandonedPill.getAttribute('title')).toBe(`Hết hạn làm tiếp lúc ${expectedVnTime}`);
  expect(abandonedPill.getAttribute('title')).not.toContain('2026-12-01T08:00:00Z');

  // Active and missing resume_active stay "Đang làm" with a distinct tone from "Bỏ dở".
  const tableRows = document.querySelectorAll('tbody tr');
  expect(tableRows.length).toBe(3);
  const activePill = tableRows[1].querySelector('.adm-status-pill');
  const unknownPill = tableRows[2].querySelector('.adm-status-pill');
  expect(activePill?.textContent).toBe('Đang làm');
  expect(activePill?.className).toContain('is-soon');
  expect(activePill?.className).not.toContain('is-archived');
  expect(unknownPill?.textContent).toBe('Đang làm');

  expect(screen.getByText('Bộ lọc “Đang làm” vẫn gồm cả phiên bỏ dở.')).toBeTruthy();
});

it('#111 shows "Bỏ dở" with VN expiry title inside session detail dialog', async () => {
  const expiredIso = '2026-12-01T08:00:00Z';
  const expectedVnTime = new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(new Date(expiredIso));
  mockState.params = new URLSearchParams('session=sess-expired');
  mockState.getSessions.mockResolvedValueOnce([]);
  mockState.getDetail.mockResolvedValueOnce({
    id: 'sess-expired',
    session_id: 'sess-expired',
    user_id: 'u1',
    user_email: 'expired@test.local',
    user_lookup_failed: false,
    mode: 'practice',
    topic: 'Travel',
    status: 'in_progress',
    started_at: '2026-11-30T08:00:00Z',
    resume_expires_at: expiredIso,
    resume_active: false,
    p1_session_id: null,
    p2_session_id: null,
    p3_session_id: null,
    full_test_siblings_lookup_failed: false,
    questions_lookup_failed: false,
    responses_lookup_failed: false,
    questions: [],
    responses: [],
  });

  render(<AdminSpeakingSessions />);

  const abandonedPill = await screen.findByText('Bỏ dở');
  expect(abandonedPill.className).toContain('is-archived');
  expect(abandonedPill.getAttribute('title')).toBe(`Hết hạn làm tiếp lúc ${expectedVnTime}`);
});
