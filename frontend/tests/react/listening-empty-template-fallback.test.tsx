import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-fixture', email: 'fixture@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

let get: ReturnType<typeof vi.fn>;
let getWith: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;
let postWith: ReturnType<typeof vi.fn>;
let patch: ReturnType<typeof vi.fn>;
let patchWith: ReturnType<typeof vi.fn>;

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
  getWith = vi.fn();
  post = vi.fn();
  postWith = vi.fn(async () => ({ renderer_affinity: 'next' }));
  patch = vi.fn();
  patchWith = vi.fn(async () => ({ attempt_id: 'att-flow-1' }));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get, getWith, post, postWith, patch, patchWith },
  });
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
    ['flow_chart_completion', { steps: [] }, { flow_direction: 'top_to_bottom' }, '.listening-next-flow-chart'],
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

  it('preserves flow-chart heading, text steps, options bank, and select/text controls when gaps are omitted, and saves exact q_num', async () => {
    const matchOptions = [
      { letter: 'A', text: 'Initial survey' },
      { letter: 'B', text: 'Literature review' },
      { letter: 'C', text: 'Lab trial' },
      { letter: 'D', text: 'Final report' },
    ];

    // 1. Empty steps with match_options -> keeps options bank & select controls via SelectTemplate.
    get.mockResolvedValueOnce(
      makePaper(
        'flow_chart_completion',
        { heading: 'Research steps', steps: [] },
        { flow_direction: 'top_to_bottom', match_options: matchOptions },
      ),
    );
    const emptyStepsView = render(<ListeningTestSession />);
    const emptySel1 = await screen.findByRole('combobox', { name: 'Answer 1', exact: true });
    const emptySel2 = await screen.findByRole('combobox', { name: 'Answer 2', exact: true });
    expect(emptyStepsView.container.querySelector('.listening-next-flow-chart')).toBeNull();
    expect(emptyStepsView.container.querySelector('.ielts-match-bank')).toBeTruthy();
    expect(within(emptySel1).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'A', 'B', 'C', 'D']);
    expect(within(emptySel2).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'A', 'B', 'C', 'D']);
    expect(emptyStepsView.container.querySelectorAll('.ielts-short-row')).toHaveLength(0);
    cleanup();

    // 2. Text-only steps (0 rendered gaps) with match_options -> keeps flow-chart heading, text step, options bank, and select controls.
    get.mockResolvedValueOnce(
      makePaper(
        'flow_chart_completion',
        { heading: 'Research steps', steps: [{ text: 'Step without gap' }] },
        { flow_direction: 'top_to_bottom', match_options: matchOptions },
      ),
    );
    const textOnlyBankView = render(<ListeningTestSession />);
    const textSel1 = await screen.findByRole('combobox', { name: 'Answer 1', exact: true });
    const textSel2 = await screen.findByRole('combobox', { name: 'Answer 2', exact: true });
    expect(textOnlyBankView.container.querySelector('.listening-next-flow-chart')).toBeTruthy();
    expect(textOnlyBankView.container.querySelector('h3')?.textContent).toBe('Research steps');
    expect(textOnlyBankView.container.querySelector('.listening-next-flow-steps')?.textContent).toContain('Step without gap');
    expect(within(screen.getByRole('complementary', { name: 'Flow chart options' })).getAllByRole('listitem')).toHaveLength(4);
    expect(within(textSel1).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'A', 'B', 'C', 'D']);
    expect(within(textSel2).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'A', 'B', 'C', 'D']);
    cleanup();

    // 3. Text-only steps without match_options -> keeps flow-chart heading, text step, and adds QuestionRows inputs.
    get.mockResolvedValueOnce(
      makePaper(
        'flow_chart_completion',
        { heading: 'Free-text flow', steps: [{ text: 'Context stage one' }] },
        { flow_direction: 'top_to_bottom' },
      ),
    );
    const textOnlyFreeView = render(<ListeningTestSession />);
    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(textOnlyFreeView.container.querySelector('.listening-next-flow-chart')).toBeTruthy();
    expect(textOnlyFreeView.container.querySelector('h3')?.textContent).toBe('Free-text flow');
    expect(textOnlyFreeView.container.querySelector('.listening-next-flow-steps')?.textContent).toContain('Context stage one');
    expect(textOnlyFreeView.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
    cleanup();

    // 4. Partial flow chart (Q1 in steps, Q2 missing) with match_options in live learner mode ->
    //    preserves flow chart + options bank, renders select controls for both Q1 & Q2, and saves exact q_num.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, '', '/listening/test/session?id=mini-empty-tpl-fixture');
    const partialFlowPaper = makePaper(
      'flow_chart_completion',
      { heading: 'Research steps', steps: [{ q_num: 1, prefix: 'Stage 1:', suffix: '' }, { text: 'Transition prose' }] },
      { flow_direction: 'top_to_bottom', match_options: matchOptions },
    );
    const inProgressReply = {
      attempt: {
        attempt_id: 'att-flow-1',
        started_at: new Date().toISOString(),
        answers: [],
        renderer_affinity: 'next',
        attempt_purpose: 'practice',
      },
    };
    get.mockImplementation(async (path: string) => (
      path.includes('/in-progress') ? inProgressReply : partialFlowPaper
    ));
    post.mockResolvedValue({ renderer_affinity: 'next' });
    getWith.mockImplementation(async (path: string) => (
      path.endsWith('/review-flags')
        ? { attempt_id: 'att-flow-1', protocol: 'question-cas-v1', review_flags: [] }
        : path.includes('/in-progress')
          ? inProgressReply
          : partialFlowPaper
    ));

    const partialView = render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));

    const sel1 = await screen.findByRole('combobox', { name: 'Answer 1', exact: true });
    const sel2 = await screen.findByRole('combobox', { name: 'Answer 2', exact: true });
    expect(partialView.container.querySelector('.listening-next-flow-chart')).toBeTruthy();
    expect(partialView.container.querySelector('h3')?.textContent).toBe('Research steps');
    expect(within(screen.getByRole('complementary', { name: 'Flow chart options' })).getAllByRole('listitem')).toHaveLength(4);
    expect(sel1.closest('#q-1')).toBeTruthy();
    expect(sel2.closest('#q-2')).toBeTruthy();
    expect(within(sel2).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'A', 'B', 'C', 'D']);

    fireEvent.change(sel1, { target: { value: 'B' } });
    fireEvent.change(sel2, { target: { value: 'D' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await waitFor(() => expect(patchWith).toHaveBeenCalledTimes(2));
    const savedBodies = patchWith.mock.calls.map((call) => call[1]);
    expect(savedBodies).toEqual([
      { q_num: 1, user_answer: 'B' },
      { q_num: 2, user_answer: 'D' },
    ]);
  });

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

  it('safely skips null elements and invalid q_num (0, empty string, null) without crashing or rendering Q0/QNaN', async () => {
    // 1. Notes with [null, valid] group & item -> renders cleanly without crashing.
    get.mockResolvedValueOnce(
      makePaper('notes_completion', {
        heading: 'Resilient Notes',
        groups: [
          null,
          {
            heading: 'Part A',
            items: [
              null,
              { indent: 0, q_num: 1, prefix: 'Surname:', suffix: '' },
              { indent: 0, q_num: 2, prefix: 'Date:', suffix: 'March' },
            ],
          },
        ],
      }),
    );
    const notesView = render(<ListeningTestSession />);
    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(notesView.container.querySelector('.ielts-notes-container')).toBeTruthy();
    expect(notesView.container.querySelector('#q-0, #q-NaN')).toBeNull();
    cleanup();

    // 2. Sentences with [null, { q_num: '' }, valid 1, valid 2] -> no crash, no Q0/QNaN.
    get.mockResolvedValueOnce(
      makePaper('sentence_completion', {
        sentences: [
          null,
          { q_num: '', prefix: 'Bad' },
          { q_num: 1, prefix: 'Surname is', suffix: '' },
          { q_num: 2, prefix: 'Date is', suffix: 'March' },
        ],
      }),
    );
    const sentView = render(<ListeningTestSession />);
    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(sentView.container.querySelectorAll('.ielts-sentence-row')).toHaveLength(2);
    expect(sentView.container.querySelector('#q-0, #q-NaN')).toBeNull();
    cleanup();

    // 3. Flow chart with [null, { q_num: '' }, valid step 1] + letter_options only -> no Q0/QNaN, selects A-D work.
    get.mockResolvedValueOnce(
      makePaper(
        'flow_chart_completion',
        { heading: 'Letter-only Flow', steps: [null, { q_num: '' }, { q_num: 1, prefix: 'Step 1' }] },
        { flow_direction: 'top_to_bottom', letter_options: ['A', 'B', 'C', 'D'] },
      ),
    );
    const letterFlowView = render(<ListeningTestSession />);
    const lSel1 = await screen.findByRole('combobox', { name: 'Answer 1', exact: true });
    const lSel2 = await screen.findByRole('combobox', { name: 'Answer 2', exact: true });
    expect(letterFlowView.container.querySelector('#q-0, #q-NaN')).toBeNull();
    expect(letterFlowView.container.querySelectorAll('.listening-next-flow-arrow')).toHaveLength(0);
    expect(within(lSel1).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'A', 'B', 'C', 'D']);
    expect(within(lSel2).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'A', 'B', 'C', 'D']);
    cleanup();

    // 4. Non-top_to_bottom flow_direction with match_options uses SelectTemplate (keeps options & selects);
    //    without options falls back to QuestionRows.
    get.mockResolvedValueOnce(
      makePaper(
        'flow_chart_completion',
        { heading: 'Horizontal Flow', steps: [{ q_num: 1, prefix: 'Step 1' }, { q_num: 2, prefix: 'Step 2' }] },
        { flow_direction: 'left_to_right', match_options: [{ letter: 'A', text: 'Alpha' }, { letter: 'B', text: 'Beta' }] },
      ),
    );
    const horizontalBankView = render(<ListeningTestSession />);
    expect(await screen.findByRole('combobox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('combobox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(horizontalBankView.container.querySelector('.listening-next-flow-chart')).toBeNull();
    expect(horizontalBankView.container.querySelector('.ielts-match-bank')).toBeTruthy();
    cleanup();

    get.mockResolvedValueOnce(
      makePaper(
        'flow_chart_completion',
        { heading: 'Horizontal Free', steps: [{ q_num: 1, prefix: 'Step 1' }, { q_num: 2, prefix: 'Step 2' }] },
        { flow_direction: 'left_to_right' },
      ),
    );
    const horizontalFreeView = render(<ListeningTestSession />);
    expect(await screen.findByRole('textbox', { name: 'Answer 1', exact: true })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Answer 2', exact: true })).toBeTruthy();
    expect(horizontalFreeView.container.querySelectorAll('.ielts-short-row')).toHaveLength(2);
  });
});
