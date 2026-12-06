import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-fixture', email: 'fixture@example.test' } }),
}));

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;

function makePaper(templateKind: string, template: Record<string, unknown>) {
  return {
    id: 'mini-empty-tpl-fixture',
    title: 'ILR-LIS-LSN-L01',
    test_type: 'mini',
    audio_url: 'https://audio.fixture.test/mini.mp3',
    sections: [
      {
        section_num: 3,
        title: 'Part 3',
        exercises: [
          {
            id: 'ex-1',
            exercise_type: 'dictation',
            payload: {
              template_kind: templateKind,
              variant: 'dictation_gap_fill',
              template,
              questions: [
                { q_num: 1, prompt: "The student's surname is ___", variant: 'sentence_inline' },
                { q_num: 2, prompt: "Maya's final interview was completed on ___ March.", variant: 'sentence_inline' },
              ],
            },
          },
        ],
      },
    ],
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/listening/test/session?id=mini-empty-tpl-fixture&admin_preview=1');
  get = vi.fn();
  post = vi.fn();
  patch = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch } });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('ListeningTestSession empty template fallback', () => {
  it('falls back to QuestionRows when form_completion has empty rows', async () => {
    get.mockResolvedValue(makePaper('form_completion', { rows: [], heading: '' }));
    const view = render(<ListeningTestSession />);

    const input1 = await screen.findByRole('textbox', { name: 'Answer 1', exact: true });
    const input2 = await screen.findByRole('textbox', { name: 'Answer 2', exact: true });
    expect(input1.closest('#q-1')).toBeTruthy();
    expect(input2.closest('#q-2')).toBeTruthy();
    expect(view.container.textContent).toContain("The student's surname is");
    expect(view.container.textContent).toContain("Maya's final interview was completed on");

    fireEvent.change(input1, { target: { value: 'Brennan' } });
    fireEvent.change(input2, { target: { value: '5th' } });
    expect((input1 as HTMLInputElement).value).toBe('Brennan');
    expect((input2 as HTMLInputElement).value).toBe('5th');
  });

  it('falls back to QuestionRows when table_completion has empty rows', async () => {
    get.mockResolvedValue(makePaper('table_completion', { rows: [], headers: [] }));
    render(<ListeningTestSession />);

    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
  });

  it.each([
    { groups: [], heading: '' },
    { groups: [{ heading: '', items: [] }], heading: '' },
  ])('falls back to QuestionRows when notes_completion has no renderable items: %j', async (tpl) => {
    get.mockResolvedValue(makePaper('notes_completion', tpl));
    render(<ListeningTestSession />);

    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
  });

  it('keeps rendering FormTemplate when form_completion has non-empty rows', async () => {
    get.mockResolvedValue(
      makePaper('form_completion', {
        heading: 'Registration Form',
        rows: [
          { label: 'Surname', q_num: 1, prefix: '' },
          { label: 'Interview date', q_num: 2, prefix: '', suffix: 'March' },
        ],
      }),
    );
    const view = render(<ListeningTestSession />);

    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(view.container.querySelector('.ielts-form-container')).toBeTruthy();
    expect(view.container.textContent).toContain('Registration Form');
  });
});
