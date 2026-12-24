import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('mode=learning'),
  usePathname: () => '/grammar',
}));

import { GrammarLearningDashboard } from '@/app/(public-content)/grammar/grammar-home-mode';
import { ClassRepeatErrorsBlock } from '@/components/admin/class-repeat-errors-block';
import { normalizeRepeatErrorsPayload } from '@/lib/admin-class-detail-model.mjs';
import { normalizeToday } from '@/lib/today-v2-model.mjs';

const repeat = (unread?: boolean) => ({
  cohort_id: 'c1',
  window_days: 30,
  ...(unread === undefined ? {} : { practice_events_unavailable: unread }),
  items: [{
    slug: 'articles', title: 'Mạo từ', category: 'foundations', grammar_href: null, student_count: 1,
    students: [{ ref: 'u-1', student_id: 's1', name: 'Lan', count: 2, of: 3 }],
  }],
});

function api(roadmap: unknown, dashboard: unknown) {
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: 'u1' } } } }) } });
  (window as any).api = { getWith: vi.fn(async (path: string) => (path === '/api/me/roadmap' ? roadmap : dashboard)) };
}

describe('849: an unread practice history says so', () => {
  beforeEach(() => { (window as any).scrollTo = vi.fn(); });
  afterEach(() => { cleanup(); delete (window as any).api; delete (window as any).getSupabase; });

  it('Grammar home does not tell the learner to start practising when the roadmap could not be read', async () => {
    api({ mode: 'static', nodes: [], unavailable: true }, { weak_areas: [], practice_events_unavailable: true });
    render(<GrammarLearningDashboard />);
    expect(await screen.findByText('Chưa đọc được lộ trình của bạn')).toBeTruthy();
    expect(screen.queryByText('Làm một bài kiểm tra để dựng lộ trình')).toBeNull();
    expect(screen.getByText(/Chưa đọc được kết quả luyện tập gần đây/)).toBeTruthy();
  });

  it('Grammar home keeps the usual invitation when there is truly no data', async () => {
    api({ mode: 'static', nodes: [] }, { weak_areas: [], practice_events_unavailable: false });
    render(<GrammarLearningDashboard />);
    expect(await screen.findByText('Làm một bài kiểm tra để dựng lộ trình')).toBeTruthy();
    expect(screen.queryByText(/Chưa đọc được/)).toBeNull();
  });

  it('Today keeps the flag that the page turns into a note', () => {
    const error = { label: 'Mạo từ', count: 1, of: 3, total_errors: 1, review_href: null };
    const read = (extra: object) => (normalizeToday({ student: { name: 'An' }, state: 'learning', repeat_error: { ...error, ...extra } }) as any)?.repeatError;
    expect(read({ practice_events_unavailable: true }).practiceUnread).toBe(true);
    expect(read({}).practiceUnread).toBe(false);
  });

  it('the class block carries the flag through the normaliser and shows it', () => {
    const { rerender } = render(<ClassRepeatErrorsBlock payload={normalizeRepeatErrorsPayload(repeat(true), 'c1') as any} />);
    expect(screen.getByRole('status').textContent).toContain('Chưa đọc được kết quả luyện tập');
    rerender(<ClassRepeatErrorsBlock payload={normalizeRepeatErrorsPayload(repeat(), 'c1') as any} />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
