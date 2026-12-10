import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { InstructorCompare } from '@/app/(authed-instructor-compare)/instructor/compare/instructor-compare';
import { MIX_CRITERIA } from '@/lib/instructor-compare-model.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-1' } }),
}));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: async () => ({ id: 'admin-1', role: 'admin', email: 'admin@example.com' }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('essay_id=essay-1&as_instructor=teacher-1'),
}));
vi.mock('@/components/staff-quick-search', () => ({ QuickSearchButton: () => null }));
vi.mock('@/components/theme-toggle-button', () => ({ ThemeToggleButton: () => null }));

function feedback(version: number, band: number) {
  return {
    overallBandScore: band,
    overallBandScoreSummary: `summary-v${version}`,
    keyTakeaways: { strengths: [`strength-v${version}`], areasForImprovement: [] },
    criteriaFeedback: Object.fromEntries(MIX_CRITERIA.map((key) => [key, {
      bandScore: band,
      feedback: `${key}-v${version}`,
      explanation: `explain-${key}-v${version}`,
    }])),
    mistakeAnalysis: [{ original: `mistake-v${version}` }],
    improvedEssay: `essay-v${version}`,
  };
}

const VERSIONS_PAYLOAD = {
  versions: [
    { version: 2, source: 'ai_pro', overall_band_score: 7, created_at: '2026-08-16T00:00:00Z', feedback_json: feedback(2, 7) },
    { version: 1, source: 'ai_pro', overall_band_score: 6, created_at: '2026-08-15T00:00:00Z', feedback_json: feedback(1, 6) },
  ],
  budget: { live_count: 2, max: 3, can_compose: true },
};

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown; WritingRenderers?: unknown }).api;
  delete (window as { api?: unknown; WritingRenderers?: unknown }).WritingRenderers;
  vi.restoreAllMocks();
});

it('shows Vietnamese impersonation audit copy and reconcile success copy while preserving pinned compose controls', async () => {
  let getCount = 0;
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    value: { SECTION_KEYS: {}, SECTION_RENDERERS: {} },
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => {
        getCount += 1;
        if (getCount === 2) throw new Error('Readback timeout');
        return VERSIONS_PAYLOAD;
      }),
      post: vi.fn(async () => ({ essay_id: 'essay-1', version: 3, source: 'composed' })),
    },
  });

  render(<InstructorCompare />);
  const banner = await screen.findByText(/Đang xem như giảng viên/);
  expect(banner.textContent).toContain('Mọi hành động được hệ thống ghi nhận kiểm tra.');
  expect(banner.textContent).not.toContain('backend ghi audit');

  fireEvent.click(screen.getByRole('button', { name: 'Tạo bản ghép và đặt hiện hành' }));
  expect(await screen.findByText(/đã được gửi nhưng chưa xác nhận được trạng thái canonical/)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Đọc lại trạng thái' }));
  expect(await screen.findByText('Đã đọc lại và xác nhận trạng thái mới nhất.')).toBeTruthy();
  expect(screen.queryByText('Đã đọc lại và xác nhận trạng thái canonical.')).toBeNull();
});
