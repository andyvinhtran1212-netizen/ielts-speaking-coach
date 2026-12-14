import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminSpeakingSessions } from '@/app/(authed-admin)/(speaking-sessions)/admin/speaking/sessions/admin-speaking-sessions';

const mockState = vi.hoisted(() => ({
  getSessions: vi.fn(),
  getDetail: vi.fn(),
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockState.replace }),
  useSearchParams: () => new URLSearchParams(),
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
