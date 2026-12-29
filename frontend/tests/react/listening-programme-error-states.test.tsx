// D-440 LIS-PROGRAMME-ERROR-STATES-1: the programme result and lesson pages
// tell a retryable load failure from a missing, not-yet-viewable or
// non-programme attempt, and Thử lại reloads in place (no page reload).
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProgrammeResult } from '@/app/(authed-listening-review)/listening/programmes/result/[attemptId]/programme-result';
import { ListeningLessonDetail } from '@/app/(authed-listening)/listening/lessons/[lessonId]/lesson-detail';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-d440' } }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const LESSON = '22222222-2222-4222-8222-222222222222';

function httpError(status: number) {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}
const resultPayload = (policy: unknown = 'report_only') => ({ programme_id: 'ielts-80-days-listening', scoring_policy: policy, title: 'Kết quả bài 1', result_summary: { checked_count: 1, correct_count: 1, item_count: 1 }, review: [] });
const lessonPayload = () => ({ programme_id: 'ielts-80-days-listening', title: 'Bài học 1', instructions: 'Nghe và điền.', outcomes: [], forms: [] });

let reload: ReturnType<typeof vi.fn>;
beforeEach(() => {
  reload = vi.fn();
  vi.stubGlobal('location', { ...window.location, reload, replace: vi.fn(), assign: vi.fn() });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); delete (window as any).api; });

function mountApi(getWith: ReturnType<typeof vi.fn>) {
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, postWith: vi.fn(), patchWith: vi.fn(async () => ({})) } });
}

describe('programme result', () => {
  it('a failed load offers Thử lại, which reads again in place and shows the result', async () => {
    const getWith = vi.fn().mockRejectedValueOnce(httpError(503)).mockResolvedValueOnce(resultPayload());
    mountApi(getWith);
    render(<ProgrammeResult attemptId={ATTEMPT} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được kết quả.');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('heading', { name: 'Kết quả bài 1' })).toBeTruthy();
    expect(getWith).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  });

  it('a network error with no status is retryable too', async () => {
    mountApi(vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    render(<ProgrammeResult attemptId={ATTEMPT} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được kết quả.');
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });

  for (const status of [404, 422]) {
    it(`${status}: says the result is not found, with no Thử lại`, async () => {
      mountApi(vi.fn().mockRejectedValue(httpError(status)));
      render(<ProgrammeResult attemptId={status === 422 ? 'not-a-uuid' : ATTEMPT} />);
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('Không tìm thấy kết quả này.');
      expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
      expect(screen.getByRole('link', { name: 'Về trang Luyện nghe' }).getAttribute('href')).toBe('/listening');
    });
  }

  for (const status of [403, 409]) {
    it(`${status}: says the result is not viewable yet, with no Thử lại`, async () => {
      mountApi(vi.fn().mockRejectedValue(httpError(status)));
      render(<ProgrammeResult attemptId={ATTEMPT} />);
      expect((await screen.findByRole('alert')).textContent).toContain('Kết quả chưa xem được lúc này.');
      expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
      expect(screen.getByRole('link', { name: 'Về trang Luyện nghe' })).toBeTruthy();
    });
  }

  it('a missing scoring policy gets the not-viewable copy, not the review link', async () => {
    mountApi(vi.fn(async () => resultPayload(null)));
    render(<ProgrammeResult attemptId={ATTEMPT} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Kết quả chưa xem được lúc này.');
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Xem chữa bài' })).toBeNull();
  });

  it('a non-programme attempt (policy "exam") links to the normal review, with no Thử lại', async () => {
    mountApi(vi.fn(async () => resultPayload('exam')));
    render(<ProgrammeResult attemptId={ATTEMPT} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Kết quả này thuộc bài nghe thường.');
    expect(screen.getByRole('link', { name: 'Xem chữa bài' }).getAttribute('href')).toBe(`/listening/review?attempt_id=${ATTEMPT}`);
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });
});

describe('programme lesson', () => {
  it('a failed load offers Thử lại, which reads again in place (no page reload) and shows the lesson', async () => {
    const getWith = vi.fn().mockRejectedValueOnce(httpError(502)).mockResolvedValueOnce(lessonPayload());
    mountApi(getWith);
    render(<ListeningLessonDetail lessonId={LESSON} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được bài học.');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('heading', { name: 'Bài học 1' })).toBeTruthy();
    expect(getWith).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  });

  for (const status of [404, 422]) {
    it(`${status}: says the lesson is gone, links back to the library, no Thử lại`, async () => {
      mountApi(vi.fn().mockRejectedValue(httpError(status)));
      render(<ListeningLessonDetail lessonId={status === 422 ? 'not-a-uuid' : LESSON} />);
      expect((await screen.findByRole('alert')).textContent).toContain('Bài học này không còn.');
      expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
      expect(screen.getAllByRole('link', { name: '← Thư viện chương trình' }).length).toBeGreaterThan(0);
    });
  }
});
