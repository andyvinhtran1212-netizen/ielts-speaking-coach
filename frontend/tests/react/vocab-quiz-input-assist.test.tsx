// D-427 VOCAB-QUIZ-INPUT-ASSIST-1: typed vocabulary/quiz answers turn off the
// phone keyboard's autocorrect/autocapitalize/spellcheck and show the Telex
// line when Vietnamese letters appear. Fields whose accepted answers include
// Vietnamese keep the keyboard aids and show no Telex line. Real routes; only
// transport, auth and navigation are synthetic.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizPlayer } from '@/app/(authed-quiz-player)/quiz/quiz-player';
import { VocabularyStudy } from '@/app/(authed-vocabulary-hub)/vocabulary/study/[sessionId]/study';
import { VocabUnitLesson } from '@/app/(authed-vocab-curated)/vocabulary/learn/[unitSlug]/vocab-unit-lesson';
import { AdvancedVocabularyLesson } from '@/app/(authed-advanced-vocab)/course/vocabulary/advanced-vocabulary-lesson';
import { TELEX_WARNING_TEXT } from '@/lib/exam-text-input';
import { withDerivedBankEligibility } from '../helpers/quiz-text-match-fixture.mjs';

const scope = vi.hoisted(() => ({ params: new URLSearchParams(), user: { id: 'learner-d427' } as { id: string } | null, status: 'signed-in' }));
vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => scope.params,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: scope.status, user: scope.user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/auth-api', () => ({ getCurrentUser: vi.fn(async () => ({ id: 'learner-d427', vocab_curated_enabled: true })) }));
vi.mock('@/components/vocabulary-audio-button', () => ({ VocabularyAudioButton: () => null }));

function expectNoKeyboardAids(field: HTMLElement) {
  expect(field.getAttribute('autocomplete')).toBe('off');
  expect(field.getAttribute('autocorrect')).toBe('off');
  expect(field.getAttribute('autocapitalize')).toBe('off');
  expect(field.getAttribute('spellcheck')).toBe('false');
}

function telexLines() {
  return Array.from(document.querySelectorAll<HTMLElement>('.lr-telex-hint'));
}

function expectTelexToggle(field: HTMLElement, line: HTMLElement) {
  expect(line.getAttribute('role')).toBe('status');
  expect(line.closest('[aria-hidden="true"]')).toBeNull();
  fireEvent.change(field, { target: { value: 'the' } });
  expect(line.textContent).toBe('');
  fireEvent.change(field, { target: { value: 'thể' } });
  expect(line.textContent).toBe(TELEX_WARNING_TEXT);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
});

describe('quiz player, both paths', () => {
  const BANK_ID = 'vocab-bank-d427';
  let accept: string[];

  beforeAll(() => {
    const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
    proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  });

  beforeEach(() => {
    scope.params = new URLSearchParams(`bank=${BANK_ID}`);
    accept = ['sustainable'];
    vi.stubGlobal('location', { href: `https://app.invalid/quiz?bank=${BANK_ID}`, assign: vi.fn(), replace: vi.fn(), pathname: '/quiz', search: `?bank=${BANK_ID}` });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    Object.assign(window, {
      getSupabase: () => ({ auth: { getSession: () => Promise.resolve({ data: { session: { access_token: 'synthetic-token', user: { id: scope.user?.id } } } }) } }),
      api: {
        base: 'https://synthetic.invalid',
        getWith: vi.fn(async (url: string) => (url.endsWith('/resume') ? [] : withDerivedBankEligibility({
          bank: { id: BANK_ID, title: 'Từ vựng Môi trường', skill_area: 'vocab', meta: { require_production_to_master: false } },
          questions: [{ qid: 'q1', item_key: 'sustainable', input: 'text', skill: 'form', prompt: 'Type the word for "bền vững".', accept }],
          word_cards: {},
        }))),
        postWith: vi.fn(async (url: string) => (url === '/api/quiz/sessions' ? { session_id: 'session-d427', resume: [] } : { ok: true })),
        patchWith: vi.fn(async () => ({ id: 'session-d427', ended_by: 'completed' })),
      },
    });
  });

  for (const room of [false, true]) {
    const label = room ? 'QuizRoom (lazy, drill flag on)' : 'plain player';

    it(`${label}: English answer field has no keyboard aids and the Telex line toggles on "thể"`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: room ? ['drill'] : [] };
      const view = render(<QuizPlayer />);
      const field = await screen.findByRole('textbox', { name: 'Đáp án của bạn' });
      expect(Boolean(view.container.querySelector('[data-exam-room]'))).toBe(room);
      expectNoKeyboardAids(field);
      const lines = telexLines();
      expect(lines).toHaveLength(1);
      expectTelexToggle(field, lines[0]);
    });

    it(`${label}: a question that accepts Vietnamese keeps spellcheck/autocorrect and shows no Telex line`, async () => {
      (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: room ? ['drill'] : [] };
      accept = ['thời gian', 'duration'];
      render(<QuizPlayer />);
      const field = await screen.findByRole('textbox', { name: 'Đáp án của bạn' });
      expect(field.getAttribute('autocomplete')).toBe('off');
      expect(field.getAttribute('autocapitalize')).toBe('off');
      expect(field.hasAttribute('autocorrect')).toBe(false);
      expect(field.hasAttribute('spellcheck')).toBe(false);
      fireEvent.change(field, { target: { value: 'thời gian' } });
      expect(telexLines()).toHaveLength(0);
      expect(screen.queryByText(TELEX_WARNING_TEXT)).toBeNull();
    });
  }
});

describe('vocabulary study session', () => {
  function sessionPayload(mode: 'test' | 'learn') {
    const card = (id: string, headword: string, gloss: string) => ({ card_id: id, prompt: gloss, expected: headword, card: { headword, gloss_vi: gloss } });
    return { id: 'sess-d427', set_id: 'set-d427', title: 'Academic Environment', revision: 1, mode, items: [card('c1', 'sustainable', 'bền vững'), card('c2', 'mitigate', 'giảm nhẹ')], answers: [], completed: false };
  }

  for (const mode of ['test', 'learn'] as const) {
    it(`${mode} mode: every answer field has no keyboard aids and its own Telex line`, async () => {
      Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(async () => sessionPayload(mode)) } });
      render(<VocabularyStudy sessionId="sess-d427" />);
      const fields = await screen.findAllByRole('textbox');
      expect(fields).toHaveLength(mode === 'test' ? 2 : 1);
      const lines = telexLines();
      expect(lines).toHaveLength(fields.length);
      fields.forEach((field, i) => {
        expectNoKeyboardAids(field);
        expectTelexToggle(field, lines[i]);
      });
    });
  }
});

describe('curated vocab unit lesson', () => {
  it('short-answer field has no keyboard aids with a Telex line; productive_transfer keeps spellcheck', async () => {
    window.history.replaceState(null, '', '/vocabulary/learn/impact');
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (path: string) => {
          if (path === '/api/vocabulary/units/impact') {
            return {
              unit_slug: 'impact', display_headword: 'impact', target_level: 'Band 7+', title_vi: 'Tác động', learning_goal_vi: 'Dùng đúng impact on',
              content: { meaning_vi: 'Tác động', construction: 'have an impact on', usage_vi: '', memory_hook_vi: '' },
              tasks: [
                { id: 't1', sequence: 1, dimension: 'form', task_type: 'controlled_gap', prompt: 'Fill the gap: Cars ____ the air.', options: [] },
                { id: 't2', sequence: 2, dimension: 'use', task_type: 'productive_transfer', prompt: 'Write one sentence about technology.', options: [] },
              ],
              sources: [],
            };
          }
          throw new Error('optional read unavailable');
        }),
      },
    });
    render(<VocabUnitLesson unitSlug="impact" />);
    const gap = await screen.findByRole('textbox', { name: 'Fill the gap: Cars ____ the air.' });
    expectNoKeyboardAids(gap);
    const lines = telexLines();
    expect(lines).toHaveLength(1);
    expectTelexToggle(gap, lines[0]);

    const transfer = screen.getByRole('textbox', { name: 'Write one sentence about technology.' });
    expect(transfer.tagName).toBe('TEXTAREA');
    expect(transfer.getAttribute('autocorrect')).toBe('off');
    expect(transfer.getAttribute('autocapitalize')).toBe('off');
    // No spellcheck attribute: the browser default (spellcheck on) stays for free writing.
    expect(transfer.hasAttribute('spellcheck')).toBe(false);
  });
});

describe('advanced vocabulary lesson', () => {
  function lessonPayload(accept: string[]) {
    return {
      bank: { id: 'bank-adv-d427' },
      assignment: { item_id: 'item-adv-d427', accepting: true },
      progress: { completed_stages: ['vocabulary'], sections: [], answers: [], controlled_rewrite_submission: null },
      lesson: {
        lesson_id: 'ADV-T01', title: 'Urban Sustainability', vocabulary: [],
        practice: { practice_1: [{ item_id: 'p1', input: 'text', prompt: 'Type the adjective for "bền vững".', accept }], practice_2: [] },
        activities: {},
      },
    };
  }

  function mount(accept: string[]) {
    window.history.replaceState(null, '', '/course/vocabulary?bank=bank-adv-d427&item=item-adv-d427');
    Object.defineProperty(window, 'api', { configurable: true, value: { get: vi.fn(async () => lessonPayload(accept)), post: vi.fn(async () => ({})) } });
    render(<AdvancedVocabularyLesson />);
  }

  it('practice text field has no keyboard aids with a Telex line', async () => {
    mount(['sustainable']);
    const field = await screen.findByRole('textbox', { name: 'Type the adjective for "bền vững".' });
    expectNoKeyboardAids(field);
    const lines = telexLines();
    expect(lines).toHaveLength(1);
    expectTelexToggle(field, lines[0]);
  });

  it('a question that accepts Vietnamese keeps spellcheck/autocorrect and shows no Telex line', async () => {
    mount(['bền vững']);
    const field = await screen.findByRole('textbox', { name: 'Type the adjective for "bền vững".' });
    expect(field.getAttribute('autocomplete')).toBe('off');
    expect(field.getAttribute('autocapitalize')).toBe('off');
    expect(field.hasAttribute('autocorrect')).toBe(false);
    expect(field.hasAttribute('spellcheck')).toBe(false);
    expect(telexLines()).toHaveLength(0);
  });
});
