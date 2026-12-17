import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: { id: 'learner-s072' } as { id: string } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ReadingMiniTestBehavior } from '@/app/(authed-reading)/reading/mini-test/reading-mini-test-behavior';
import { ReadingTestBehavior } from '@/app/(authed-reading)/reading/test/reading-test-behavior';

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-s072' };
  window.history.replaceState(null, '', '/reading/test');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S072 /reading/test & /reading/mini-test dynamic metadata & filter cleanup', () => {
  it('derives /reading/test header structure & duration dynamically and omits disabled General Training option', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) {
        return {
          total: 3,
          items: [
            {
              id: 't1',
              test_id: 'TEST-SHORT',
              title: 'Two-Passage Exam',
              module: 'academic',
              passage_count: 2,
              total_questions: 26,
              time_limit_minutes: 40,
            },
            {
              id: 't2',
              test_id: 'TEST-STD',
              title: 'Standard Exam',
              module: 'academic',
              passage_count: 3,
              total_questions: 40,
              time_limit_minutes: 60,
            },
            {
              id: 't3',
              test_id: 'TEST-SPARSE',
              title: 'Sparse Exam',
              module: 'academic',
            },
          ],
        };
      }
      if (path.startsWith('/api/student/skill-hub')) return { history: [] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingTestBehavior />);
    expect(container.querySelector('#rv-structure-count')?.textContent).toBe('—');
    expect(container.querySelector('#rv-duration-count')?.textContent).toBe('—');
    expect(screen.getByRole('heading', { name: 'Chọn đề và bắt đầu làm bài', level: 2 })).toBeTruthy();

    await waitFor(() => expect(container.querySelectorAll('#rv-grid .rv-card')).toHaveLength(3));
    expect(container.querySelector('#rv-total-count')?.textContent).toBe('3');
    expect(container.querySelector('#rv-structure-count')?.textContent).toBe('2–3 đoạn · 26–40 câu');
    expect(container.querySelector('#rv-duration-count')?.textContent).toBe('40–60 phút');

    const cards = Array.from(container.querySelectorAll<HTMLElement>('#rv-grid .rv-card'));
    const cardText = (el: HTMLElement) => (el.textContent || '').replace(/\s+/g, ' ');
    expect(cardText(cards[0])).toContain('2 đoạn văn');
    expect(cardText(cards[0])).toContain('26 câu hỏi');
    expect(cardText(cards[0])).toContain('40 phút');
    expect(cardText(cards[0])).toContain('FULL TEST');
    expect(cardText(cards[0])).not.toContain('TEST-SHORT');
    expect(cardText(cards[1])).toContain('FULL TEST');
    expect(cardText(cards[1])).not.toContain('TEST-STD');
    expect(cardText(cards[2])).toContain('FULL TEST');
    expect(cardText(cards[2])).not.toContain('TEST-SPARSE');
    expect(cards[0].getAttribute('href')).toContain('test_id=TEST-SHORT');
    expect(cardText(cards[2])).toContain('— đoạn văn');
    expect(cardText(cards[2])).toContain('— câu hỏi');
    expect(cardText(cards[2])).toContain('— phút');

    const select = screen.getByLabelText('Mô-đun') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((o) => o.value);
    expect(optionValues).toEqual(['', 'academic']);
    expect(Array.from(select.options).some((o) => o.disabled)).toBe(false);
    expect(within(select).queryByText(/General Training/i)).toBeNull();
  });

  it('shows exact single values when all /reading/test items share 3 passages, 40 questions, 60 minutes', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) {
        return {
          total: 1,
          items: [
            {
              id: 't1',
              test_id: 'TEST-60',
              title: 'Full 60 Exam',
              module: 'academic',
              passage_count: 3,
              total_questions: 40,
              time_limit_minutes: 60,
            },
          ],
        };
      }
      return { history: [] };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingTestBehavior />);
    await waitFor(() => expect(container.querySelectorAll('#rv-grid .rv-card')).toHaveLength(1));
    expect(container.querySelector('#rv-structure-count')?.textContent).toBe('3 đoạn · 40 câu');
    expect(container.querySelector('#rv-duration-count')?.textContent).toBe('60 phút');
  });

  it('keeps /reading/mini-test duration range dynamic and omits disabled General Training option', async () => {
    window.history.replaceState(null, '', '/reading/mini-test');
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) {
        return {
          total: 2,
          items: [
            {
              id: 'm1',
              test_id: 'MINI-01',
              title: 'Mini 15',
              module: 'academic',
              passage_count: 1,
              total_questions: 13,
              time_limit_minutes: 15,
            },
            {
              id: 'm2',
              test_id: 'MINI-02',
              title: 'Mini 25',
              module: 'academic',
              passage_count: 1,
              total_questions: 14,
              time_limit_minutes: 25,
            },
          ],
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingMiniTestBehavior />);
    await waitFor(() => expect(container.querySelectorAll('#rv-grid .rv-card')).toHaveLength(2));
    expect(container.querySelector('#rv-duration-count')?.textContent).toBe('15–25 phút');
    const miniCards = Array.from(container.querySelectorAll<HTMLElement>('#rv-grid .rv-card'));
    expect(miniCards[0].textContent).not.toContain('MINI-01');
    expect(miniCards[1].textContent).not.toContain('MINI-02');
    expect(miniCards[0].getAttribute('href')).toContain('test_id=MINI-01');
    expect(miniCards[1].getAttribute('href')).toContain('test_id=MINI-02');

    const select = screen.getByLabelText('Mô-đun') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'academic']);
    expect(Array.from(select.options).some((o) => o.disabled)).toBe(false);
    expect(within(select).queryByText(/General Training/i)).toBeNull();
  });
});
