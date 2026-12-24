import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ArticleBehavior } from '@/app/(public-content)/grammar/[category]/[slug]/article-behavior';
import { GrammarLearningDashboard, GrammarModeSwitcher } from '@/app/(public-content)/grammar/grammar-home-mode';
import { PersonalRoadmap } from '@/app/(public-content)/grammar/roadmap/personal-roadmap';
import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { buildFixtureCheckVerdict, withDerivedBankEligibility } from '../helpers/quiz-text-match-fixture.mjs';

const scope = vi.hoisted(() => ({
  authStatus: 'signed-in' as 'signed-in' | 'signed-out',
  user: { id: 'learner-grammar' } as { id: string } | null,
  params: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAuth: () => ({ status: scope.authStatus, user: scope.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  scope.params = new URLSearchParams();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).getSupabase;
  delete (window as any).api;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/');
});

describe('S-010: Empty Grammar Personal Roadmap points to Grammar Exercises', () => {
  it('links empty roadmap CTA to /grammar/exercises instead of /speaking', async () => {
    scope.authStatus = 'signed-in';
    scope.user = { id: 'learner-grammar' };
    window.history.replaceState(null, '', '/grammar/roadmap');
    (window as any).api = {
      getWith: vi.fn(async () => ({ mode: 'static', weak_count: 0, nodes: [] })),
    };

    render(<PersonalRoadmap />);
    const cta = await screen.findByRole('link', { name: 'Bắt đầu luyện tập' });
    expect(cta.getAttribute('href')).toBe('/grammar/exercises');
  });
});

describe('S-012: Grammar Wiki & Roadmap login links preserve safe next=', () => {
  it('sets ?next=/grammar?mode=learning on guest Learning tab CTA even when switching from ?xem=az', async () => {
    window.history.replaceState(null, '', '/grammar?xem=az');
    scope.params = new URLSearchParams('xem=az');
    (window as any).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: null } }) },
    });
    (window as any).api = { getWith: vi.fn() };

    const learning = <GrammarLearningDashboard />;
    const view = render(
      <GrammarModeSwitcher reference={<div>Tra cứu</div>} learning={learning} />,
    );
    const preSwitchLink = await screen.findByRole('link', { name: /Đăng nhập/, hidden: true });
    expect(preSwitchLink.getAttribute('href')).toBe('/login?next=%2Fgrammar%3Fmode%3Dlearning');

    fireEvent.click(screen.getByRole('tab', { name: /Học & luyện/ }));
    scope.params = new URLSearchParams(window.location.search);
    view.rerender(
      <GrammarModeSwitcher reference={<div>Tra cứu</div>} learning={learning} />,
    );
    const link = await screen.findByRole('link', { name: /Đăng nhập/ });
    expect(link.getAttribute('href')).toBe('/login?next=%2Fgrammar%3Fmode%3Dlearning');
  });

  it('redirects signed-out /grammar/roadmap visitors to /login?next=%2Fgrammar%2Froadmap', async () => {
    scope.authStatus = 'signed-out';
    scope.user = null;
    const replace = vi.fn();
    vi.stubGlobal('location', {
      href: 'https://app.invalid/grammar/roadmap',
      pathname: '/grammar/roadmap',
      search: '',
      assign: vi.fn(),
      replace,
    });
    (window as any).api = { getWith: vi.fn() };

    render(<PersonalRoadmap />);
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/login?next=%2Fgrammar%2Froadmap');
    });
  });
});

describe('S-011: Grammar article quick-check preserves return_to back to the article', () => {
  beforeEach(() => {
    (window as any).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: null } }) },
    });
  });

  it('appends return_to to exercise CTA on article and preserves from=learning', async () => {
    window.history.replaceState(null, '', '/grammar/verbs/tenses?from=learning');
    (window as any).api = {
      getWith: vi.fn(async () => ({ available: true, bank_id: 'bank-tenses', questions: 5 })),
    };

    render(
      <div>
        <div id="exercise-cta" hidden>
          <a id="exercise-cta-link" href="#">Kiểm tra nhanh</a>
          <span id="exercise-cta-sub" />
        </div>
        <ArticleBehavior category="verbs" slug="tenses" />
      </div>,
    );

    await waitFor(() => {
      const link = document.getElementById('exercise-cta-link') as HTMLAnchorElement;
      expect(link.getAttribute('href')).toBe('/quiz?bank=bank-tenses&return_to=%2Fgrammar%2Fverbs%2Ftenses%3Ffrom%3Dlearning');
    });
    expect((document.getElementById('exercise-cta') as HTMLElement).hidden).toBe(false);
  });

  it('returns from Grammar quiz summary to the source article while blocking unsafe return_to', async () => {
    scope.authStatus = 'signed-in';
    scope.user = { id: 'learner-grammar' };
    (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['drill'] };
    const bankId = 'grammar-bank-1';
    scope.params = new URLSearchParams(`bank=${bankId}&return_to=%2Fgrammar%2Fverbs%2Ftenses%3Ffrom%3Dlearning`);
    vi.stubGlobal('location', {
      href: `https://app.invalid/quiz?${scope.params.toString()}`,
      pathname: '/quiz',
      search: `?${scope.params.toString()}`,
      assign: vi.fn(),
      replace: vi.fn(),
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    (window as any).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: 'tok', user: { id: 'learner-grammar' } } } }) },
    });
    const bankPayload = {
      bank: { id: bankId, title: 'Tenses Quick Check', skill_area: 'grammar', meta: { require_production_to_master: false } },
      questions: [
        { qid: 'q1', item_key: 'present-simple', input: 'choice', skill: 'meaning', prompt: 'Choose present simple meaning', options: ['a', 'b'], answer: 0 },
        { qid: 'q2', item_key: 'present-simple', input: 'choice', skill: 'form', prompt: 'Choose present simple form', options: ['a', 'b'], answer: 0 },
      ],
      word_cards: {},
    };
    (window as any).api = {
      base: 'https://synthetic.invalid',
      getWith: vi.fn(async (url: string) => (url.endsWith('/resume') ? [] : withDerivedBankEligibility(bankPayload))),
      postWith: vi.fn(async (url: string, body?: any) => {
        if (url === '/api/quiz/sessions') return { session_id: 'sess-g1', resume: [] };
        if (url.endsWith('/check')) return buildFixtureCheckVerdict(bankPayload, body);
        return { ok: true };
      }),
      patchWith: vi.fn(async () => ({ id: 'sess-g1', ended_by: 'completed' })),
    };

    const finishQuiz = async () => {
      for (let step = 0; step < 5; step += 1) {
        const done = await waitFor(() => {
          if (screen.queryByRole('link', { name: 'Về Grammar' })) return true;
          if (screen.queryByRole('button', { name: 'a' })) return false;
          throw new Error('waiting for question or summary');
        });
        if (done) return;
        fireEvent.click(screen.getByRole('button', { name: 'a' }));
        fireEvent.click(await screen.findByRole('button', { name: /Câu tiếp theo|Hoàn thành|Tiếp/ }));
      }
      await screen.findByRole('link', { name: 'Về Grammar' });
    };

    render(<QuizPlayer />);
    await finishQuiz();

    const backToArticle = screen.getByRole('link', { name: 'Về bài vừa đọc' });
    expect(backToArticle.getAttribute('href')).toBe('/grammar/verbs/tenses?from=learning');
    expect(screen.getByRole('link', { name: 'Về Grammar' }).getAttribute('href')).toBe('/grammar');

    cleanup();
    scope.params = new URLSearchParams(`bank=${bankId}&return_to=%2F..%2F%2Fevil.invalid`);
    render(<QuizPlayer />);
    await finishQuiz();
    expect(screen.queryByRole('link', { name: 'Về bài vừa đọc' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Về bài giảng' })).toBeNull();
  });
});
