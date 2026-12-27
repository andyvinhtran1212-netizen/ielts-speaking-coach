// Mục 859 Nhánh 2 (Gói J · Điều kiện 4): React test using the REAL null payload
// (`quiz_sessions: null, unavailable: ['quiz_sessions']`), NOT missing fields.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useVocabularyHub } from '@/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior';

const mockGetBrowserJson = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/browser-api', () => ({ getBrowserJson: (...args: any[]) => mockGetBrowserJson(...args) }));
vi.mock('@/lib/vocabulary-sets-api', () => ({
  useVocabularyResource: () => ({ data: null, error: null, retry: vi.fn() }),
}));

function StatsProbe() {
  const { stats, statsError } = useVocabularyHub();
  if (statsError) return <p>stats failed</p>;
  if (!stats) return <p>loading</p>;
  return (
    <section>
      <div data-testid="saved">{stats.saved}</div>
      <div data-testid="recalled">{stats.recalled ?? '—'}</div>
      <div data-testid="quizzes">{stats.quizzes ?? '—'}</div>
    </section>
  );
}

beforeEach(() => {
  mockGetBrowserJson.mockReset();
  mockGetBrowserJson.mockImplementation(async (path: string) => {
    if (path === '/auth/me') return { flashcard_enabled: false, d1_enabled: false, vocab_curated_enabled: false };
    return { items: [] };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('859 Nhánh 2 C: vocabulary hub renders — instead of 0 when quiz_sessions is null', () => {
  it('shows — for null quiz_sessions with unavailable flag, keeping real wallet count', async () => {
    Object.assign(window, {
      api: {
        getWith: vi.fn(async () => ({
          skills: {
            vocabulary: {
              wallet_words: 4,
              quiz_words_mastered: null,
              quiz_sessions: null,
              unavailable: ['quiz_sessions'],
            },
          },
        })),
      },
    });
    render(<StatsProbe />);
    expect((await screen.findByTestId('saved')).textContent).toBe('4');
    expect(screen.getByTestId('recalled').textContent).toBe('—');
    expect(screen.getByTestId('quizzes').textContent).toBe('—');
  });

  it('shows 0 when quiz_sessions is genuinely 0', async () => {
    Object.assign(window, {
      api: {
        getWith: vi.fn(async () => ({
          skills: {
            vocabulary: {
              wallet_words: 0,
              quiz_words_mastered: 0,
              quiz_sessions: 0,
              unavailable: [],
            },
          },
        })),
      },
    });
    render(<StatsProbe />);
    expect((await screen.findByTestId('saved')).textContent).toBe('0');
    expect(screen.getByTestId('recalled').textContent).toBe('0');
    expect(screen.getByTestId('quizzes').textContent).toBe('0');
  });

  it('reports a failed read when the whole vocabulary block could not be built', async () => {
    Object.assign(window, {
      api: {
        // What the aggregator answers when `user_vocabulary` cannot be read.
        getWith: vi.fn(async () => ({
          skills: { vocabulary: { status: 'active', last_activity_at: null, primary_cta: null, primary_cta_url: null } },
        })),
      },
    });
    render(<StatsProbe />);
    expect(await screen.findByText('stats failed')).toBeTruthy();
    expect(screen.queryByTestId('saved')).toBeNull();
  });
});
