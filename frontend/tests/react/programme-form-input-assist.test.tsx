/** D-423 PROGRAMME-INPUT-ASSIST-1: typed programme answers do not autocorrect. */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import native from '../fixtures/listening-source-multi-gap.json';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'assist-learner' } }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  localStorage.clear(); vi.stubGlobal('crypto', { randomUUID: () => 'assist-claim' });
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { fn(0); return 1; });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Object.assign(window, { api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn(async () => ({})) } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const OFF = { spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off', autocomplete: 'off' };
const attrs = (el: Element) => Object.fromEntries(Object.keys(OFF).map((name) => [name, el.getAttribute(name)]));

it('multi-gap and short-answer boxes turn off autocorrect; choice and written boxes are unchanged', async () => {
  const gap = { ...native.questions[0], q_num: 1, options: {} };
  const questions = [
    gap,
    { q_num: 2, source_item_id: 'item-2', prompt: 'Short answer prompt', response_type: 'short_answer', options: {} },
    { q_num: 3, source_item_id: 'item-3', prompt: 'Choice prompt', response_type: 'single_choice', options: { A: 'Alpha', B: 'Beta' } },
    { q_num: 4, source_item_id: 'item-4', prompt: 'Written prompt', response_type: 'written', options: {} },
  ];
  window.api.getWith = vi.fn(async (url: string) => url.endsWith('/guided-state') ? { items: [] } : {
    title: 'Input assist form', programme_id: 'ielts-80-days-listening', replay_policy: 'allowed', scoring_policy: 'report_only',
    audio_url: '/day.mp3', source_blocks: [], sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions } }] }],
  });
  window.api.postWith = vi.fn(async () => ({ attempt_id: 'assist-attempt', answers: [] }));

  render(<ProgrammeFormRunner testId="assist-form" />);
  const gapInputs = await Promise.all(gap.fields.map((field) => screen.findByRole('textbox', {
    name: new RegExp(field.prompt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  })));
  expect(gapInputs.length).toBeGreaterThan(0);
  for (const input of gapInputs) expect(attrs(input)).toEqual(OFF);

  const textareas = Array.from(document.querySelectorAll('textarea'));
  expect(textareas).toHaveLength(2);
  const [shortBox, writtenBox] = textareas;
  expect(attrs(shortBox)).toEqual(OFF);
  expect(attrs(writtenBox)).toEqual({ spellcheck: null, autocorrect: null, autocapitalize: null, autocomplete: null });

  for (const radio of screen.getAllByRole('radio')) {
    expect(attrs(radio)).toEqual({ spellcheck: null, autocorrect: null, autocapitalize: null, autocomplete: null });
  }
});
