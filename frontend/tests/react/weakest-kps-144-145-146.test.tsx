import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vocabScope = vi.hoisted(() => ({
  auth: { status: 'signed-in', user: { id: 'learner-146' } as { id: string } | null },
  currentUser: async () => ({ flashcard_enabled: false, d1_enabled: false, vocab_curated_enabled: false }),
}));

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('view=today'),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => vocabScope.auth }));
vi.mock('@/lib/auth-api', () => ({ getCurrentUser: () => vocabScope.currentUser() }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { KpWeakWidget } from '@/app/(authed-session-result)/result/session-result-behavior';
import { VocabularyHubBehavior } from '@/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
  sessionStorage.clear();
});

function mountPractice(opts: {
  sessionId?: string | null;
  isFirstQuestion?: boolean;
  focusEligible?: boolean;
  examRoomMode?: boolean;
  fullTestMode?: boolean;
  sittingId?: string | null;
}) {
  const controller = new SpeakingPlayerController({ document });
  controller.currentState = 'prep';
  controller.updateView('frame', {
    sessionId: opts.sessionId ?? 'sess-144',
    examRoomMode: opts.examRoomMode ?? false,
    fullTestMode: opts.fullTestMode ?? false,
    sittingId: opts.sittingId ?? null,
  });
  controller.updateView('prep', {
    isFirstQuestion: opts.isFirstQuestion ?? true,
    focusEligible: opts.focusEligible ?? true,
  });
  return render(<PracticePageShell player={controller as any} />);
}

describe('#144 SPK-PREP-FOCUS-1', () => {
  it('shows 2 weakest grammar KPs (no links) on Q1 of normal practice and persists "Ẩn" in sessionStorage', async () => {
    const getWith = vi.fn().mockResolvedValue({
      items: [
        { ref_slug: 'articles', title: 'Mạo từ', score: -0.4, evidence_count: 1 },
        { ref_slug: 'past-simple', title: 'Quá khứ đơn', score: -1.8, evidence_count: 2 },
        { ref_slug: 'conditionals', title: null, score: -1.2, evidence_count: 3 },
      ],
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    mountPractice({ sessionId: 'sess-hide-test' });
    const box = await screen.findByTestId('prep-focus-reminder');
    expect(box.textContent).toContain('Lần này để ý:');
    expect(box.textContent).toContain('Quá khứ đơn');
    expect(box.textContent).toContain('Conditionals');
    expect(box.textContent).not.toContain('Mạo từ');
    expect(within(box).queryAllByRole('link')).toHaveLength(0);
    expect(getWith).toHaveBeenCalledWith(
      '/api/me/kp-mastery?status=weak&kp_type=grammar',
      {},
      expect.objectContaining({ noRedirect: true }),
    );

    const hideBtn = within(box).getByRole('button', { name: 'Ẩn' });
    expect(hideBtn.style.minHeight).toBe('44px');
    fireEvent.click(hideBtn);
    expect(screen.queryByTestId('prep-focus-reminder')).toBeNull();
    expect(sessionStorage.getItem('spk-prep-focus-hidden:sess-hide-test')).toBe('1');

    // Remounting same session keeps it hidden.
    cleanup();
    getWith.mockClear();
    mountPractice({ sessionId: 'sess-hide-test' });
    await act(async () => {});
    expect(screen.queryByTestId('prep-focus-reminder')).toBeNull();
    expect(getWith).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'question 2', isFirstQuestion: false },
    { label: 'test_part / test_full (focusEligible=false)', focusEligible: false },
    { label: 'examRoomMode=true', examRoomMode: true },
    { label: 'fullTestMode=true', fullTestMode: true },
    { label: 'mock sittingId', sittingId: 'sit-1' },
  ])('does not render or fetch for $label', async (opts) => {
    const getWith = vi.fn().mockResolvedValue({
      items: [{ ref_slug: 'tenses', title: 'Tenses', score: -2.0, evidence_count: 3 }],
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    mountPractice(opts);
    await act(async () => {});
    expect(screen.queryByTestId('prep-focus-reminder')).toBeNull();
    expect(getWith).not.toHaveBeenCalled();
  });

  it.each([
    ['empty list', async () => ({ items: [] })],
    ['API error', async () => { throw new Error('boom'); }],
  ])('renders nothing on %s', async (_label, handler) => {
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(handler) } });
    mountPractice({ sessionId: 'sess-empty' });
    await act(async () => {});
    expect(screen.queryByTestId('prep-focus-reminder')).toBeNull();
  });
});

describe('#145 SPK-RESULT-WEAKEST-1', () => {
  it('displays the 3 weakest grammar KPs (ties by evidence_count, missing score last) while keeping total n = 4', async () => {
    const getWith = vi.fn().mockResolvedValue({
      items: [
        { ref_slug: 'missing-score', title: 'Missing Score', category: 'c', anchor: 'a' },
        { ref_slug: 'tie-low', title: 'Tie Low', category: 'c', anchor: 'a', score: -1.0, evidence_count: 1 },
        { ref_slug: 'tie-high', title: 'Tie High', category: 'c', anchor: 'a', score: -1.0, evidence_count: 4 },
        { ref_slug: 'weakest', title: 'Weakest One', category: 'tenses', anchor: 's1', score: -2.0, evidence_count: 1 },
      ],
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<KpWeakWidget requestKey="r-145" />);
    await screen.findByText('4 điểm ngữ pháp cần củng cố qua các buổi luyện của bạn.');
    const links = Array.from(container.querySelectorAll('a[href^="/grammar/"]:not([href="/grammar/roadmap"])'));
    expect(links.map((a) => a.textContent)).toEqual(['Weakest One', 'Tie High', 'Tie Low']);
    expect(screen.queryByText('Missing Score')).toBeNull();
    expect(links[0].getAttribute('href')).toBe('/grammar/tenses/weakest#s1');
  });
});

describe('#146 VOCAB-HUB-WEAKEST-1', () => {
  it('keeps the 6 weakest vocab KPs, excludes grammar and 7th-weakest/non-finite items', async () => {
    const getWith = vi.fn(async (url: string) => {
      if (url === '/api/me/kp-mastery?status=weak&kp_type=vocab') {
        return {
          items: [
            { kp_id: 'v-str', kp_type: 'vocab', ref_slug: 'str-score', title: 'StringScore', score: '-9.0' },
            { kp_id: 'v-miss', kp_type: 'vocab', ref_slug: 'no-score', title: 'NoScore' },
            { kp_id: 'g-1', kp_type: 'grammar', ref_slug: 'g-bad', title: 'GrammarIgnored', score: -9.9 },
            { kp_id: 'v-7', kp_type: 'vocab', ref_slug: 's7', title: 'Weak7', score: -0.1 },
            { kp_id: 'v-1', kp_type: 'vocab', ref_slug: 's1', title: 'Weak1', score: -1.9 },
            { kp_id: 'v-6', kp_type: 'vocab', ref_slug: 's6', title: 'Weak6', score: -0.4 },
            { kp_id: 'v-3', kp_type: 'vocab', ref_slug: 's3', title: 'Weak3', score: -1.2 },
            { kp_id: 'v-5', kp_type: 'vocab', ref_slug: 's5', title: 'Weak5', score: -0.6 },
            { kp_id: 'v-2', kp_type: 'vocab', ref_slug: 's2', title: 'Weak2', score: -1.5 },
            { kp_id: 'v-4', kp_type: 'vocab', ref_slug: 's4', title: 'Weak4', score: -0.9 },
          ],
        };
      }
      if (url.includes('home-summary')) return { skills: { vocabulary: {} } };
      return { sets: [], courses: [], cohorts: [], sessions: [] };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<VocabularyHubBehavior />);
    const section = await screen.findByRole('region', { name: 'Khái niệm từ vựng cần ôn' });
    await waitFor(() => expect(within(section).getByText('Weak1')).toBeTruthy());
    const titles = Array.from(section.querySelectorAll('.vs-word strong')).map((el) => el.textContent);
    expect(titles).toEqual(['Weak1', 'Weak2', 'Weak3', 'Weak4', 'Weak5', 'Weak6']);
    for (const excluded of ['Weak7', 'StringScore', 'NoScore', 'GrammarIgnored']) {
      expect(within(section).queryByText(excluded)).toBeNull();
    }
  });
});
