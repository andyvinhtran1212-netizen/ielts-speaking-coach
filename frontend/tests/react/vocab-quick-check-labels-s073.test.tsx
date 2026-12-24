import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { VocabularyHubBehavior } from '@/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior';
import { quizAreaModel } from '@/lib/quiz-player-model.mjs';
import { buildFixtureCheckVerdict, withDerivedBankEligibility } from '../helpers/quiz-text-match-fixture.mjs';

vi.mock('client-only', () => ({}));

const scope = vi.hoisted(() => ({
  params: new URLSearchParams('view=review'),
  auth: { status: 'signed-in', user: { id: 'learner-a' } as { id: string } | null },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => scope.params,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => scope.auth }));
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: async () => ({ flashcard_enabled: true, d1_enabled: true, vocab_curated_enabled: false }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const BANK_ID = 'vocab-bank-s073';
const SESSION_ID = 'session-s073';

function untitledBank() {
  return {
    bank: { id: BANK_ID, title: '', skill_area: 'vocab', meta: { require_production_to_master: false } },
    questions: [
      { qid: 'q1', item_key: 'alpha', input: 'choice', skill: 'meaning', prompt: 'Meaning of alpha?', options: ['first', 'second'], answer: 0 },
      { qid: 'q2', item_key: 'alpha', input: 'choice', skill: 'form', prompt: 'Form of alpha?', options: ['first', 'second'], answer: 0 },
    ],
    word_cards: {},
  };
}

const MASTERED = [{ item_key: 'alpha', skills_passed: ['meaning', 'form'], credit_count: 2 }];

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  scope.params = new URLSearchParams('view=review');
  scope.auth = { status: 'signed-in', user: { id: 'learner-a' } };
  delete (window as any).__averAuthMeSingleFlight;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
  delete (window as any).__averAuthMeSingleFlight;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

describe('K-D52-S073 Quick Check naming alignment', () => {
  it.each(['review', 'lookup'] as const)('vocabulary hub (%s view) uses Quick Check and avoids internal "hiện có"', async (view) => {
    scope.params = new URLSearchParams(`view=${view}`);
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        getWith: vi.fn(async (url: string) => {
          if (url.includes('home-summary')) return {};
          if (url.includes('/api/vocabulary/categories')) {
            return [{ slug: 'education', title: 'Education', article_count: 5, topic_id: 'topic-edu' }];
          }
          return { sets: [], courses: [], cohorts: [], sessions: [] };
        }),
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ categories: [] }), { status: 200 })));

    const { container } = render(<VocabularyHubBehavior />);
    if (view === 'review') {
      await screen.findByRole('heading', { name: 'Từ cá nhân và bài luyện tập' });
      expect(screen.getByRole('link', { name: 'Quick Check theo chủ đề' }).getAttribute('href')).toBe('/vocabulary/practice');
      expect(screen.getByRole('link', { name: 'Lịch sử Quick Check' }).getAttribute('href')).toBe('/quiz/progress?skill_area=vocab');
    } else {
      await screen.findByRole('heading', { name: 'Tra cứu và thư viện mở' });
      expect(await screen.findByRole('link', { name: 'Quick Check' })).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Chọn chủ đề luyện' })).toBeNull();
    }
    expect(container.textContent).not.toContain('hiện có');
    expect(container.textContent).not.toContain('Quick-Check');
  });

  it('quizAreaModel uses Quick Check labels for vocab and preserves Grammar labels', () => {
    const vocabArea = quizAreaModel({ bank: { skill_area: 'vocab' } });
    expect(vocabArea.backHref).toBe('/vocabulary/practice');
    expect(vocabArea.backLabel).toBe('Quick Check');
    expect(vocabArea.summaryBackLabel).toBe('← Về Quick Check');

    const grammarArea = quizAreaModel({ bank: { skill_area: 'grammar' } });
    expect(grammarArea.backHref).toBe('/grammar');
    expect(grammarArea.backLabel).toBe('Grammar');
    expect(grammarArea.summaryBackLabel).toBe('← Về Grammar');
  });

  it('QuizPlayer gate, untitled play, and summary render "Quick Check" without "Quick-Check" or "Mastery"', async () => {
    scope.params = new URLSearchParams(`bank=${BANK_ID}`);
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));

    let resumePayload: unknown[] = MASTERED;
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      writable: true,
      value: () => ({ auth: { getSession: () => Promise.resolve({ data: { session: { access_token: 'tok', user: { id: 'learner-a' } } } }) } }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        base: 'https://synthetic.invalid',
        getWith: vi.fn(async (url: string) => (url.endsWith('/resume') ? resumePayload : withDerivedBankEligibility(untitledBank()))),
        postWith: vi.fn(async (url: string, body?: any) => {
          if (url === '/api/quiz/sessions') return { session_id: SESSION_ID, resume: resumePayload };
          if (url.endsWith('/check')) return buildFixtureCheckVerdict(untitledBank(), body);
          return { ok: true };
        }),
        patchWith: vi.fn(async () => ({ id: SESSION_ID, ended_by: 'completed' })),
      },
    });

    const gateView = render(<QuizPlayer />);
    await screen.findByText('Quick Check · Tiến độ');
    expect(gateView.container.textContent).not.toContain('Quick-Check');
    expect(gateView.container.textContent).not.toContain('Mastery');
    expect(screen.getByRole('link', { name: /Quick Check/ }).getAttribute('href')).toBe('/vocabulary/practice');
    gateView.unmount();

    resumePayload = [];
    const playView = render(<QuizPlayer />);
    const heading = await screen.findByRole('heading', { name: 'Quick Check', level: 1 });
    expect(heading).toBeTruthy();
    expect(screen.getByRole('link', { name: /Quick Check/ }).getAttribute('href')).toBe('/vocabulary/practice');
    expect(playView.container.textContent).not.toContain('Quick-Check');

    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'first' }));
      fireEvent.click(await screen.findByRole('button', { name: /Tiếp/ }));
    }

    await screen.findByText('Quick Check · Kết quả phiên');
    expect(screen.getByRole('link', { name: '← Về Quick Check' }).getAttribute('href')).toBe('/vocabulary/practice');
    expect(playView.container.textContent).not.toContain('Quick-Check');
  });
});
