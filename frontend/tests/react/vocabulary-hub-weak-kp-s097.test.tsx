import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VocabularyHubBehavior } from '@/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior';

const scope = vi.hoisted(() => ({
  auth: { status: 'signed-in', user: { id: 'learner-s097-a' } as { id: string } | null },
  currentUser: async () => ({ flashcard_enabled: true, d1_enabled: false, vocab_curated_enabled: false }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('view=today'),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => scope.auth }));
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: () => scope.currentUser(),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const EMPTY_CATALOG = { sets: [], courses: [], cohorts: [], sessions: [] };

describe('K-D52-S097: VocabularyHub fetches and renders weak vocab KP mastery fail-closed', () => {
  beforeEach(() => {
    scope.auth = { status: 'signed-in', user: { id: 'learner-s097-a' } };
    scope.currentUser = async () => ({ flashcard_enabled: true, d1_enabled: false, vocab_curated_enabled: false });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).api;
  });

  it('calls GET /api/me/kp-mastery?status=weak&kp_type=vocab and renders "Khái niệm từ vựng cần ôn" items with lookup links', async () => {
    const getWith = vi.fn(async (url: string) => {
      if (url === '/api/me/kp-mastery?status=weak&kp_type=vocab') {
        return {
          counts: { weak: 2, learning: 0, strong: 0 },
          items: [
            {
              kp_id: 'kp-1',
              kp_type: 'vocab',
              ref_slug: 'acquire',
              anchor: '',
              level: 'B2',
              title: 'acquire',
              category: 'education',
              score: -1.5,
              status: 'weak',
              evidence_count: 2,
            },
            {
              kp_id: 'kp-2',
              kp_type: 'vocab',
              ref_slug: 'mitigate',
              anchor: '',
              level: '',
              title: 'mitigate',
              category: null,
              score: -0.8,
              status: 'weak',
              evidence_count: 1,
            },
            {
              kp_id: 'kp-bad',
              kp_type: 'grammar',
              ref_slug: 'tenses',
              title: 'Ignored Grammar KP',
            },
          ],
        };
      }
      if (url.includes('home-summary')) {
        return { skills: { vocabulary: { wallet_words: 12, quiz_words_mastered: 3, quiz_sessions: 1 } } };
      }
      return EMPTY_CATALOG;
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<VocabularyHubBehavior />);

    const section = await screen.findByRole('region', { name: 'Khái niệm từ vựng cần ôn' });
    expect(within(section).getByRole('heading', { name: 'Khái niệm từ vựng cần ôn' })).toBeTruthy();
    await waitFor(() => expect(within(section).getByText('acquire')).toBeTruthy());
    expect(within(section).getByText('CEFR B2 · 2 lần ghi nhận')).toBeTruthy();
    expect(within(section).getByText('mitigate')).toBeTruthy();
    expect(within(section).queryByText('Ignored Grammar KP')).toBeNull();

    const links = within(section).getAllByRole('link', { name: 'Tra cứu từ' });
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/vocabulary?cat=education&slug=acquire',
    ]);
    expect(getWith).toHaveBeenCalledWith(
      '/api/me/kp-mastery?status=weak&kp_type=vocab',
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('shows empty state when weak vocab items array is empty', async () => {
    const getWith = vi.fn(async (url: string) => {
      if (url === '/api/me/kp-mastery?status=weak&kp_type=vocab') {
        return { counts: { weak: 0, learning: 0, strong: 0 }, items: [] };
      }
      if (url.includes('home-summary')) return { skills: { vocabulary: {} } };
      return EMPTY_CATALOG;
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<VocabularyHubBehavior />);

    const section = await screen.findByRole('region', { name: 'Khái niệm từ vựng cần ôn' });
    expect(await within(section).findByText('Chưa có khái niệm từ vựng cần ôn.')).toBeTruthy();
  });

  it.each([
    ['rejected request', async () => { throw new Error('503 unavailable'); }],
    ['malformed payload without items array', async () => ({ unexpected: true })],
  ])('fails closed cleanly on %s without blocking sets/stats', async (_label, kpHandler) => {
    const getWith = vi.fn(async (url: string) => {
      if (url === '/api/me/kp-mastery?status=weak&kp_type=vocab') return kpHandler();
      if (url.includes('home-summary')) {
        return { skills: { vocabulary: { wallet_words: 5, quiz_words_mastered: 1, quiz_sessions: 1 } } };
      }
      return EMPTY_CATALOG;
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<VocabularyHubBehavior />);

    const section = await screen.findByRole('region', { name: 'Khái niệm từ vựng cần ôn' });
    expect(await within(section).findByText('Chưa tải được danh sách khái niệm từ vựng cần ôn.')).toBeTruthy();
    expect(screen.getByText('5')).toBeTruthy();
  });

  it('clears prior account weak vocab items synchronously on account switch', async () => {
    let resolveB!: (value: unknown) => void;
    const pendingB = new Promise((resolve) => { resolveB = resolve; });
    let bRequested = false;
    const getWith = vi.fn(async (url: string) => {
      if (url === '/api/me/kp-mastery?status=weak&kp_type=vocab') {
        if (scope.auth.user?.id === 'learner-s097-a') {
          return {
            counts: { weak: 1, learning: 0, strong: 0 },
            items: [{ kp_id: 'kp-a', kp_type: 'vocab', ref_slug: 'resilient', title: 'resilient' }],
          };
        }
        bRequested = true;
        return pendingB;
      }
      if (url.includes('home-summary')) return { skills: { vocabulary: {} } };
      return EMPTY_CATALOG;
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const view = render(<VocabularyHubBehavior />);
    await screen.findByText('resilient');

    scope.auth = { status: 'signed-in', user: { id: 'learner-s097-b' } };
    view.rerender(<VocabularyHubBehavior />);

    expect(screen.queryByText('resilient')).toBeNull();
    await waitFor(() => expect(bRequested).toBe(true));
    expect(screen.queryByText('resilient')).toBeNull();
    resolveB({ counts: { weak: 0, learning: 0, strong: 0 }, items: [] });
    await screen.findByText('Chưa có khái niệm từ vựng cần ôn.');
  });

  it('aborts in-flight kp-mastery request on account switch and ignores stale resolution', async () => {
    let resolveA!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    const signals: AbortSignal[] = [];
    const getWith = vi.fn((url: string, _headers?: unknown, opts?: { signal?: AbortSignal }) => {
      if (url === '/api/me/kp-mastery?status=weak&kp_type=vocab') {
        if (opts?.signal) signals.push(opts.signal);
        if (signals.length === 1) {
          return new Promise((resolve) => { resolveA = resolve; });
        }
        return new Promise((resolve) => { resolveB = resolve; });
      }
      if (url.includes('home-summary')) return Promise.resolve({ skills: { vocabulary: {} } });
      return Promise.resolve(EMPTY_CATALOG);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const view = render(<VocabularyHubBehavior />);
    await waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);

    scope.auth = { status: 'signed-in', user: { id: 'learner-s097-b' } };
    view.rerender(<VocabularyHubBehavior />);

    expect(signals[0].aborted).toBe(true);
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[1].aborted).toBe(false);

    resolveA({
      counts: { weak: 1, learning: 0, strong: 0 },
      items: [{ kp_id: 'kp-stale', kp_type: 'vocab', ref_slug: 'resilient', title: 'resilient' }],
    });
    await Promise.resolve();
    expect(screen.queryByText('resilient')).toBeNull();

    resolveB({ counts: { weak: 0, learning: 0, strong: 0 }, items: [] });
    await screen.findByText('Chưa có khái niệm từ vựng cần ôn.');
  });

  it.each(['resolve', 'reject'] as const)(
    'renders resolved stats and profile shortcuts immediately while kp-mastery is pending, then handles %s',
    async (outcome) => {
      let resolveKp!: (value: unknown) => void;
      let rejectKp!: (reason?: unknown) => void;
      const pendingKp = new Promise((resolve, reject) => {
        resolveKp = resolve;
        rejectKp = reject;
      });
      scope.currentUser = async () => ({
        flashcard_enabled: true,
        d1_enabled: false,
        vocab_curated_enabled: true,
      });
      const getWith = vi.fn((url: string) => {
        if (url === '/api/me/kp-mastery?status=weak&kp_type=vocab') return pendingKp;
        if (url.includes('home-summary')) {
          return Promise.resolve({
            skills: { vocabulary: { wallet_words: 14, quiz_words_mastered: 6, quiz_sessions: 3 } },
          });
        }
        return Promise.resolve(EMPTY_CATALOG);
      });
      Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

      render(<VocabularyHubBehavior />);

      // While kp-mastery is still pending, resolved metrics & profile shortcut render immediately.
      expect(await screen.findByText('14')).toBeTruthy();
      expect(screen.getByText('6')).toBeTruthy();
      expect(screen.getByText('3')).toBeTruthy();
      const curatedShortcut = await screen.findByRole('link', { name: 'Học có chủ đích' });
      expect(curatedShortcut.getAttribute('href')).toBe('/vocabulary/learn');

      const section = screen.getByRole('region', { name: 'Khái niệm từ vựng cần ôn' });
      expect(within(section).queryByText('Chưa tải được danh sách khái niệm từ vựng cần ôn.')).toBeNull();
      expect(within(section).queryByText('Chưa có khái niệm từ vựng cần ôn.')).toBeNull();

      if (outcome === 'resolve') {
        resolveKp({
          counts: { weak: 1, learning: 0, strong: 0 },
          items: [
            {
              kp_id: 'kp-1',
              kp_type: 'vocab',
              ref_slug: 'coherent',
              level: 'C1',
              title: 'coherent',
              category: 'academic',
              evidence_count: 3,
            },
          ],
        });
        expect(await within(section).findByText('coherent')).toBeTruthy();
      } else {
        rejectKp(new Error('503 temporary timeout'));
        expect(
          await within(section).findByText('Chưa tải được danh sách khái niệm từ vựng cần ôn.'),
        ).toBeTruthy();
      }
    },
  );
});
