import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-fixture', email: 'fixture@example.test' } }),
}));

let get: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;

function makePaper(
  templateKind: string,
  template: Record<string, unknown>,
  metadata?: Record<string, unknown>,
) {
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
              ...(metadata ? { metadata } : {}),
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

describe('ListeningTestSession empty or incomplete template fallback', () => {
  it('falls back to QuestionRows when form_completion has empty rows', async () => {
    get.mockResolvedValue(makePaper('form_completion', { rows: [], heading: '' }));
    const view = render(<ListeningTestSession />);

    const input1 = await screen.findByRole('textbox', { name: 'Answer 1', exact: true });
    const input2 = await screen.findByRole('textbox', { name: 'Answer 2', exact: true });
    expect(view.container.querySelector('.ielts-form-container')).toBeNull();
    expect(view.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
    expect(input1.closest('.ielts-short-row')).toBeTruthy();
    expect(input2.closest('.ielts-short-row')).toBeTruthy();
    expect(input1.closest('#q-1')).toBeTruthy();
    expect(input2.closest('#q-2')).toBeTruthy();
    expect(view.container.textContent).toContain("The student's surname is");
    expect(view.container.textContent).toContain("Maya's final interview was completed on");

    fireEvent.change(input1, { target: { value: 'Brennan' } });
    fireEvent.change(input2, { target: { value: '5th' } });
    expect((input1 as HTMLInputElement).value).toBe('Brennan');
    expect((input2 as HTMLInputElement).value).toBe('5th');
  });

  it('falls back to QuestionRows when form_completion has only text/example rows or partial coverage', async () => {
    get.mockResolvedValueOnce(
      makePaper('form_completion', {
        heading: 'Form',
        rows: [{ label: 'Name', example: 'Brennan' }, { label: 'Note', text: 'Bring ID' }],
      }),
    );
    const view1 = render(<ListeningTestSession />);
    const input1 = await screen.findByRole('textbox', { name: 'Answer 1', exact: true });
    const input2 = await screen.findByRole('textbox', { name: 'Answer 2', exact: true });
    expect(view1.container.querySelector('.ielts-form-container')).toBeNull();
    expect(view1.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
    expect(input1.closest('.ielts-short-row')).toBeTruthy();
    expect(input2.closest('.ielts-short-row')).toBeTruthy();
    cleanup();

    get.mockResolvedValueOnce(
      makePaper('form_completion', {
        heading: 'Form',
        rows: [{ label: 'Surname', q_num: 1, prefix: '' }],
      }),
    );
    const view2 = render(<ListeningTestSession />);
    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(view2.container.querySelector('.ielts-form-container')).toBeNull();
    expect(view2.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
  });

  it('falls back to QuestionRows when table_completion has empty, text-only, or partial rows', async () => {
    get.mockResolvedValueOnce(makePaper('table_completion', { rows: [], headers: [] }));
    const view1 = render(<ListeningTestSession />);
    const t1 = await screen.findByRole('textbox', { name: 'Answer 1', exact: true });
    const t2 = await screen.findByRole('textbox', { name: 'Answer 2', exact: true });
    expect(view1.container.querySelector('.ielts-table-container')).toBeNull();
    expect(view1.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
    expect(t1.closest('.ielts-short-row')).toBeTruthy();
    expect(t2.closest('.ielts-short-row')).toBeTruthy();
    cleanup();

    get.mockResolvedValueOnce(
      makePaper('table_completion', {
        headers: ['Col'],
        rows: [[[{ text: 'Prose only' }]], [[{ q_num: 1, prefix: 'Only' }]]],
      }),
    );
    const view2 = render(<ListeningTestSession />);
    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(view2.container.querySelector('.ielts-table-container')).toBeNull();
    expect(view2.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
  });

  it.each([
    { groups: [], heading: '' },
    { groups: [{ heading: '', items: [] }], heading: '' },
    { groups: [{ heading: 'Section A', items: [{ text: 'Plain note without gap' }] }], heading: 'Notes' },
    { groups: [{ heading_segments: [{ text: 'Heading without gap' }], items: [] }], heading: 'Notes' },
    { groups: [{ heading: 'Partial', items: [{ q_num: 1, prefix: 'Surname:' }] }], heading: 'Notes' },
  ])('falls back to QuestionRows when notes_completion has missing or partial gaps: %j', async (tpl) => {
    get.mockResolvedValue(makePaper('notes_completion', tpl));
    const view = render(<ListeningTestSession />);

    const input1 = await screen.findByRole('textbox', { name: 'Answer 1', exact: true });
    const input2 = await screen.findByRole('textbox', { name: 'Answer 2', exact: true });
    expect(view.container.querySelector('.ielts-notes-container')).toBeNull();
    expect(view.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
    expect(input1.closest('.ielts-short-row')).toBeTruthy();
    expect(input2.closest('.ielts-short-row')).toBeTruthy();
  });

  it.each([
    ['summary_completion', { paragraph: 'A summary without any gap tokens.' }, undefined, '.ielts-summary-paragraph'],
    ['summary_completion', { paragraph: 'Surname {{Q1}} without question two.' }, undefined, '.ielts-summary-paragraph'],
    ['sentence_completion', { sentences: [{ q_num: 1, prefix: 'Only one', suffix: '' }] }, undefined, '.ielts-sentence-row'],
    ['flow_chart_completion', { steps: [{ text: 'Step without gap' }] }, { flow_direction: 'top_to_bottom' }, '.listening-next-flow-chart'],
    ['flow_chart_completion', { steps: [{ q_num: 1, prefix: 'Step 1' }] }, { flow_direction: 'top_to_bottom' }, '.listening-next-flow-chart'],
  ] as const)(
    'falls back to QuestionRows when %s template lacks required gaps (%j)',
    async (kind, tpl, metadata, selector) => {
      get.mockResolvedValue(makePaper(kind, tpl, metadata));
      const view = render(<ListeningTestSession />);

      const input1 = await screen.findByRole('textbox', { name: 'Answer 1', exact: true });
      const input2 = await screen.findByRole('textbox', { name: 'Answer 2', exact: true });
      expect(view.container.querySelector(selector)).toBeNull();
      expect(view.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
      expect(input1.closest('.ielts-short-row')).toBeTruthy();
      expect(input2.closest('.ielts-short-row')).toBeTruthy();
    },
  );

  it('keeps rendering FormTemplate when form_completion covers all questions', async () => {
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
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(view.container.querySelector('.ielts-form-container')).toBeTruthy();
    expect(view.container.querySelectorAll('.ielts-short-row')).toHaveLength(0);
    expect(view.container.textContent).toContain('Registration Form');
  });

  it('keeps rendering TableTemplate when table_completion covers all questions', async () => {
    get.mockResolvedValue(
      makePaper('table_completion', {
        heading: 'Schedule',
        headers: ['Item', 'Detail'],
        rows: [
          ['Surname', [{ q_num: 1, prefix: '' }]],
          ['Date', { q_num: 2, prefix: '', suffix: 'March' }],
        ],
      }),
    );
    const view = render(<ListeningTestSession />);

    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(view.container.querySelector('.ielts-table-container')).toBeTruthy();
    expect(view.container.querySelectorAll('.ielts-short-row')).toHaveLength(0);
    expect(view.container.textContent).toContain('Schedule');
  });

  it('keeps rendering NotesTemplate when notes_completion covers all questions', async () => {
    get.mockResolvedValue(
      makePaper('notes_completion', {
        heading: 'Candidate Notes',
        groups: [
          {
            heading_segments: [{ text: 'Applicant' }, { q_num: 1, prefix: '—' }],
            items: [{ indent: 0, text: 'Interview' }, { indent: 1, q_num: 2, prefix: 'on', suffix: 'March' }],
          },
        ],
      }),
    );
    const view = render(<ListeningTestSession />);

    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(view.container.querySelector('.ielts-notes-container')).toBeTruthy();
    expect(view.container.querySelectorAll('.ielts-short-row')).toHaveLength(0);
    expect(view.container.textContent).toContain('Candidate Notes');
  });

  it('keeps rendering SummaryTemplate and SentenceTemplate when all questions are covered', async () => {
    get.mockResolvedValueOnce(
      makePaper('summary_completion', {
        paragraph: 'The student is {{Q1}} and finishes on {{Q2}}.',
      }),
    );
    const summaryView = render(<ListeningTestSession />);
    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(summaryView.container.querySelector('.ielts-summary-paragraph')).toBeTruthy();
    expect(summaryView.container.querySelectorAll('.ielts-short-row')).toHaveLength(0);
    cleanup();

    get.mockResolvedValueOnce(
      makePaper('sentence_completion', {
        sentences: [
          { q_num: 1, prefix: 'Surname is', suffix: '' },
          { q_num: 2, prefix: 'Completed on', suffix: 'March.' },
        ],
      }),
    );
    const sentenceView = render(<ListeningTestSession />);
    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(sentenceView.container.querySelectorAll('.ielts-sentence-row')).toHaveLength(2);
    expect(sentenceView.container.querySelectorAll('.ielts-short-row')).toHaveLength(0);
  });
});
