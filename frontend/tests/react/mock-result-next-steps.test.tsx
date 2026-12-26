import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockResultBehavior } from '@/app/(authed-mock-result)/tests/mock/result/mock-result-behavior';

let learnerV2State: 'on' | 'off' = 'off';
let resultPayload: Record<string, unknown>;
let sittingsResponse: unknown;
let sittingsShouldReject = false;

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-a' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('sitting=sit-cur'),
}));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({
    state: learnerV2State,
    accountId: learnerV2State === 'on' ? 'learner-a' : null,
  }),
}));

const realNow = Date.now;
beforeEach(() => {
  // The year of the sittings below: seen in another year their dates carry it (item 1073).
  const shift = Date.parse('2026-12-10T09:00:00Z') - realNow();
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
  learnerV2State = 'off';
  sittingsShouldReject = false;
  sittingsResponse = { sittings: [] };
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (url: string) => {
        if (url === '/api/mock-exams/my-sittings') {
          if (sittingsShouldReject) throw new Error('network');
          return sittingsResponse;
        }
        return resultPayload;
      }),
    },
  });
});

afterEach(() => cleanup());

describe('MOCK-RESULT-NEXT-1', () => {
  it('v1 renders neutral comparison + weakest-skill link under the band card when eligible', async () => {
    learnerV2State = 'off';
    resultPayload = {
      final_bands: { listening: 6.5, reading: 5.5, writing: 6.0, speaking: 7.0, overall: 6.5 },
      overall_min_skills: 4,
      banded_skill_count: 4,
      released_at: '2026-12-10T09:00:00Z',
    };
    sittingsResponse = {
      sittings: [
        {
          sitting_id: 'sit-cur',
          title: 'Đề 2',
          released: true,
          released_at: '2026-12-10T09:00:00Z',
          overall: 6.5,
          banded_skill_count: 4,
          overall_min_skills: 4,
        },
        {
          sitting_id: 'sit-prev',
          title: 'Đề 1',
          released: true,
          released_at: '2026-12-04T09:00:00Z',
          overall: 6.0,
          banded_skill_count: 4,
          overall_min_skills: 4,
        },
      ],
    };

    render(<MockResultBehavior />);

    const hints = await screen.findByTestId('mock-v1-next-hints');
    expect(hints.closest('.trf-noprint')).not.toBeNull();
    const compare = await screen.findByTestId('mock-prior-comparison');
    expect(compare.textContent).toBe('Lần trước (Đề 1, 04/12): Band 6.0 · Lần này: Band 6.5');
    expect(compare.textContent).not.toMatch(/tiến bộ/i);

    const weakest = screen.getByTestId('mock-weakest-skill');
    expect(weakest.textContent).toContain('Kỹ năng thấp nhất: Reading (5.5)');
    const link = screen.getByRole('link', { name: 'Luyện Reading →' });
    expect(link.getAttribute('href')).toBe('/reading?hub=1');

    // Placed right after #overall
    const overallCard = document.getElementById('overall');
    expect(overallCard?.nextElementSibling).toBe(hints);
  });

  it('v1 hides weakest-skill prompt and comparison when only 1 skill is banded and prior is unready', async () => {
    learnerV2State = 'off';
    resultPayload = {
      final_bands: { writing: 5.5, overall: 5.5 },
      overall_min_skills: 4,
      banded_skill_count: 1,
      released_at: '2026-12-10T09:00:00Z',
    };
    sittingsResponse = {
      sittings: [
        {
          sitting_id: 'sit-prev',
          title: 'Đề chưa đủ',
          released: true,
          released_at: '2026-12-04T09:00:00Z',
          overall: 6.0,
          banded_skill_count: 3,
          overall_min_skills: 4,
        },
      ],
    };

    render(<MockResultBehavior />);
    await screen.findByText('Chưa có Overall');
    expect(screen.queryByTestId('mock-v1-next-hints')).toBeNull();
    expect(screen.queryByTestId('mock-prior-comparison')).toBeNull();
    expect(screen.queryByTestId('mock-weakest-skill')).toBeNull();
  });

  it('v2 elevates weakest skill as primary exit, moves Danh sách thi thử to secondary, and renders neutral comparison', async () => {
    learnerV2State = 'on';
    resultPayload = {
      is_assigned: true,
      assigned_skills: ['listening', 'reading', 'writing', 'speaking'],
      final_bands: { listening: 5.5, reading: 5.5, writing: 6.5, speaking: 7.0, overall: 6.0 },
      overall_min_skills: 4,
      banded_skill_count: 4,
      released_at: '2026-12-10T09:00:00Z',
    };
    sittingsResponse = {
      sittings: [
        {
          sitting_id: 'sit-prev',
          title: 'Đề 1',
          released: true,
          released_at: '2026-12-04T09:00:00Z',
          overall: 6.5,
          banded_skill_count: 4,
          overall_min_skills: 4,
        },
      ],
    };

    render(<MockResultBehavior />);

    const primary = await screen.findByRole('link', { name: 'Luyện Listening →' });
    expect(primary.getAttribute('href')).toBe('/listening');
    expect(primary.closest('[data-exit]')?.getAttribute('data-exit')).toBe('next');
    expect(screen.getByText('Listening 5.5 là kỹ năng thấp nhất lần này')).toBeTruthy();

    const secondary = screen.getByRole('link', { name: 'Danh sách thi thử' });
    expect(secondary.getAttribute('href')).toBe('/tests');
    expect(secondary.closest('[data-exit]')?.getAttribute('data-exit')).toBe('review');

    const compare = await screen.findByTestId('mock-prior-comparison');
    expect(compare.textContent).toBe('Lần trước (Đề 1, 04/12): Band 6.5 · Lần này: Band 6.0');
  });

  it('v2 with one assigned band practises that skill, not called the lowest, and survives a my-sittings error', async () => {
    learnerV2State = 'on';
    sittingsShouldReject = true;
    resultPayload = {
      is_assigned: true,
      assigned_skills: ['reading'],
      final_bands: { listening: 4.5, reading: 6.0, overall: 6.0 },
      overall_min_skills: 1,
      banded_skill_count: 1,
      released_at: '2026-12-10T09:00:00Z',
    };

    render(<MockResultBehavior />);

    const practise = await screen.findByRole('link', { name: 'Luyện Reading →' });
    expect(practise.getAttribute('href')).toBe('/reading?hub=1');
    expect(screen.getByRole('link', { name: 'Danh sách thi thử' }).getAttribute('href')).toBe('/tests');
    expect(screen.queryByRole('link', { name: 'Bài tiếp' })).toBeNull();
    expect(screen.queryByTestId('mock-prior-comparison')).toBeNull();
    expect(screen.queryByText(/kỹ năng thấp nhất/i)).toBeNull();
  });

  it('v2 without any band offers the exam list alone, as a secondary exit (RESULTSHEET-0065 FR-050)', async () => {
    learnerV2State = 'on';
    resultPayload = { final_bands: {}, overall_min_skills: 4, banded_skill_count: 0, released_at: '2026-12-10T09:00:00Z' };

    render(<MockResultBehavior />);

    const list = await screen.findByRole('link', { name: 'Danh sách thi thử' });
    expect(list.closest('[data-exit]')?.getAttribute('data-exit')).toBe('review');
    expect(document.querySelectorAll('[data-exit]')).toHaveLength(1);
  });
});
