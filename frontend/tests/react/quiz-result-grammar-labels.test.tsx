import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { buildFixtureCheckVerdict, withDerivedBankEligibility } from '../helpers/quiz-text-match-fixture.mjs';

// D-454 QUIZ-RESULT-GRAMMAR-LABELS-1: the Quick Check Grammar result screen
// names grammar points with the bank's Vietnamese labels (EXAMDRILL-0073
// FR-011), never the raw item key; a chip still opens its card by that key.

vi.mock('client-only', () => ({}));

const scope = vi.hoisted(() => ({
  params: new URLSearchParams(''),
  auth: { status: 'signed-in', user: { id: 'learner-a' } as { id: string } | null },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => scope.params,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => scope.auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const BANK_ID = 'grammar-bank-d454';
const SESSION_ID = 'session-d454';
const KEY = 'ee-passive-affected';
const LABEL = 'Thể bị động: affected (không phải effected)';

function grammarBank(meta: Record<string, unknown>, wordCards: Record<string, unknown> = {}) {
  return {
    bank: {
      id: BANK_ID, title: 'Quick Check — Affect vs Effect', skill_area: 'grammar',
      meta: { require_production_to_master: false, max_attempts_per_word: 2, ...meta },
    },
    questions: [
      { qid: 'q1', item_key: KEY, input: 'choice', skill: 'usage', prompt: 'The crops were badly ___ by the drought.', options: ['affected', 'effected'], answer: 0 },
      { qid: 'q2', item_key: KEY, input: 'choice', skill: 'form', prompt: 'Has the change been ___?', options: ['affected', 'effected'], answer: 0 },
    ],
    word_cards: wordCards,
  };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  scope.params = new URLSearchParams(`bank=${BANK_ID}`);
  scope.auth = { status: 'signed-in', user: { id: 'learner-a' } };
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    writable: true,
    value: () => ({ auth: { getSession: () => Promise.resolve({ data: { session: { access_token: 'tok', user: { id: 'learner-a' } } } }) } }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

function serve(payload: ReturnType<typeof grammarBank>) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      base: 'https://synthetic.invalid',
      getWith: vi.fn(async (url: string) => (url.endsWith('/resume') ? [] : withDerivedBankEligibility(payload))),
      postWith: vi.fn(async (url: string, body?: any) => {
        if (url === '/api/quiz/sessions') return { session_id: SESSION_ID, resume: [] };
        if (url.endsWith('/check')) return buildFixtureCheckVerdict(payload, body);
        return { ok: true };
      }),
      patchWith: vi.fn(async () => ({ id: SESSION_ID, ended_by: 'completed' })),
    },
  });
}

async function missEveryQuestion() {
  // Two wrong answers exhaust the point (max_attempts_per_word: 2): it is the
  // most-practised point and is carried to "Cần ôn lại".
  for (let i = 0; i < 2; i += 1) {
    fireEvent.click(await screen.findByRole('button', { name: 'effected' }));
    fireEvent.click(await screen.findByRole('button', { name: /Tiếp/ }));
  }
  await screen.findByText('Quick Check · Kết quả phiên');
}

describe('Quick Check Grammar result labels', () => {
  it('names the point with the bank label in "Điểm luyện nhiều nhất" and "Cần ôn lại"; the chip opens the card by the raw key', async () => {
    serve(grammarBank({ item_labels: { [KEY]: LABEL } }, {
      [KEY]: { headword: KEY, definition_vi: 'Thẻ điểm ngữ pháp bị động' },
    }));
    const view = render(<QuizPlayer />);
    await missEveryQuestion();

    const hardest = screen.getByText('Điểm luyện nhiều nhất').closest('.qz-result-row') as HTMLElement;
    expect(hardest.textContent).toContain(`${LABEL} · 2 lần`);
    const chip = screen.getByRole('button', { name: LABEL });
    const summary = view.container.querySelector('section[aria-labelledby="qz-summary-title"]') as HTMLElement;
    expect(summary.textContent).not.toContain(KEY);
    expect(summary.textContent).not.toContain('ee passive affected');

    fireEvent.click(chip);
    expect(await screen.findByText('Thẻ điểm ngữ pháp bị động')).toBeTruthy();
  });

  it('a point the bank does not name reads "Điểm ngữ pháp N", never the key', async () => {
    serve(grammarBank({}));
    const view = render(<QuizPlayer />);
    await missEveryQuestion();

    const hardest = screen.getByText('Điểm luyện nhiều nhất').closest('.qz-result-row') as HTMLElement;
    expect(hardest.textContent).toContain('Điểm ngữ pháp 1 · 2 lần');
    expect(screen.getByText('Điểm ngữ pháp 1', { selector: '.qz-chip' })).toBeTruthy();
    const summary = view.container.querySelector('section[aria-labelledby="qz-summary-title"]') as HTMLElement;
    expect(summary.textContent).not.toContain('ee passive affected');
  });
});
