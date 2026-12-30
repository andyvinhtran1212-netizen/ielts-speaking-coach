// Item 1384: the page must not mount the Chấm tab (and read its roster) for a moment
// before it lands on the tab the exam state asks for.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const mounted = vi.fn();
vi.mock('@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews', () => ({
  AdminMockReviews: () => { mounted(); return <p>Bàn chấm</p>; },
}));

import { MockExamDetail } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/[examId]/mock-exam-detail';

afterEach(() => {
  cleanup();
  mounted.mockClear();
  delete (window as { api?: unknown }).api;
});

it.each([
  ['de', false, 'Đề thi'],
  ['', true, 'Phân tích sau thi'],
])('link tab "%s" with the flag %s opens its tab without touching Chấm', async (tab, enabled, heading) => {
  const get = vi.fn(async (path: string) => {
    if (path === '/admin/mock-exams') {
      return { exams: [{ id: 'ex-1', code: 'M1', title: 'Mock 1', status: 'published', exam_mode: 'sequential', exam_mode_v2: 'live', display_state: 'released', skills: ['listening'], listening_test_id: 'l-1', audience_count: 2 }] };
    }
    if (path === '/admin/runtime-flags') return { flags: [{ key: 'mock_exam_audiences', enabled }] };
    throw Object.assign(new Error('Not Found'), { status: 404 });
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
  render(<MockExamDetail examId="ex-1" initialTab={tab} />);
  expect(await screen.findByRole('heading', { name: heading })).toBeTruthy();
  expect(mounted).not.toHaveBeenCalled();
});
