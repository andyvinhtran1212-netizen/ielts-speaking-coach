import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningPracticeRun } from '@/app/(authed-listening-practice-run)/listening/practice-run/practice-run-player';
import { GapInput } from '@/components/exam-room/questions/gap-input';
import { QUESTION_STRINGS_EN } from '@/components/exam-room/questions';
import { TELEX_WARNING_TEXT } from '@/lib/exam-text-input';

let mockSearch = '';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-fixture', email: 'fixture@example.test' } }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

function expectFourExamInputProps(input: HTMLElement) {
  expect(input.getAttribute('autocomplete')).toBe('off');
  expect(input.getAttribute('spellcheck')).toBe('false');
  expect(input.getAttribute('autocorrect')).toBe('off');
  expect(input.getAttribute('autocapitalize')).toBe('off');
}

describe('LR-GAP-INPUT-ASSIST-1 across Reading, Listening, Practice Run, and shared GapInput', () => {
  beforeEach(() => {
    mockSearch = '';
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => text });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('Reading: applies 4 input props across standalone, inline, summary, and diagram gaps and toggles pre-mounted role=status after containers', async () => {
    window.history.replaceState(null, '', '/reading/exam/session?test_id=rdg-gap&admin_preview=1');
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => ({
          test_id: 'rdg-gap',
          title: 'Reading Gap Assist',
          time_limit_minutes: 60,
          total_questions: 4,
          passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Body text.' }],
          questions: [
            { q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'What is the capital?', payload: {} },
            { q_num: 2, passage_order: 1, question_type: 'sentence_completion', prompt: 'The town grew around ____ in 1900.', payload: {} },
            {
              q_num: 3,
              passage_order: 1,
              question_type: 'summary_completion',
              prompt: 'Summary',
              payload: { template: { summary_text: 'Early visitors arrived by {{3}} before summer.' } },
            },
            {
              q_num: 4,
              passage_order: 1,
              question_type: 'diagram_label_completion',
              prompt: 'Main turbine blade',
              payload: { image_url: 'https://example.test/diagram.png' },
            },
          ],
        })),
        getWith: vi.fn(),
        post: vi.fn(),
        patch: vi.fn(),
      },
    });

    const view = render(<ReadingExamSession />);
    const inputs = await Promise.all([1, 2, 3, 4].map((q) => screen.findByRole('textbox', { name: `Answer ${q}` })));
    inputs.forEach(expectFourExamInputProps);

    // Pre-mounted empty role="status" containers exist for each gap group/card, outside inline sentence <p>.
    const statuses = view.container.querySelectorAll('p.lr-telex-hint[role="status"]');
    expect(statuses).toHaveLength(4);
    statuses.forEach((node) => expect(node.textContent).toBe(''));
    expect(view.container.querySelector('.exam-q__prompt--inline [role="status"]')).toBeNull();
    expect(view.container.querySelector('.exam-summary__prose [role="status"]')).toBeNull();

    // Typing Vietnamese Telex triggers warning in the corresponding group status without mutating value.
    fireEvent.change(inputs[1], { target: { value: 'frê' } });
    expect((inputs[1] as HTMLInputElement).value).toBe('frê');
    const q2Card = view.container.querySelector('#q-2')!;
    expect(within(q2Card as HTMLElement).getByRole('status').textContent).toBe(TELEX_WARNING_TEXT);

    // Inline prompt <p> contains no status child; status sits right after it inside .exam-q__body.
    const inlinePrompt = q2Card.querySelector('.exam-q__prompt--inline')!;
    expect(inlinePrompt.querySelector('[role="status"]')).toBeNull();
    expect(inlinePrompt.nextElementSibling?.getAttribute('role')).toBe('status');

    // Summary gap shows warning right after .exam-gap-box--summary, never inside .exam-summary__prose.
    fireEvent.change(inputs[2], { target: { value: 'ađress' } });
    const summaryGroup = view.container.querySelector('[data-question-type="summary_completion"].exam-questions__group')!;
    expect(within(summaryGroup as HTMLElement).getByRole('status').textContent).toBe(TELEX_WARNING_TEXT);

    // Diagram gap shows warning inside .exam-diagram-container right after <ol>.
    fireEvent.change(inputs[3], { target: { value: 'bôk' } });
    const diagramBox = view.container.querySelector('.exam-diagram-container')!;
    expect(diagramBox.lastElementChild?.getAttribute('role')).toBe('status');
    expect(diagramBox.lastElementChild?.textContent).toBe(TELEX_WARNING_TEXT);

    // Clearing Vietnamese letters hides the warning while keeping the role="status" element mounted.
    fireEvent.change(inputs[1], { target: { value: 'centre' } });
    expect(within(q2Card as HTMLElement).getByRole('status').textContent).toBe('');
    fireEvent.change(inputs[2], { target: { value: 'café' } });
    expect(within(summaryGroup as HTMLElement).getByRole('status').textContent).toBe('');
    fireEvent.change(inputs[3], { target: { value: '' } });
    expect(diagramBox.lastElementChild?.textContent).toBe('');
  });

  it('Listening test: applies 4 input props to GapInput and toggles pre-mounted role=status without blocking submit', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=lis-gap&admin_preview=1');
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => ({
          id: 'lis-gap',
          title: 'Listening Gap Assist',
          test_type: 'mini',
          audio_url: 'https://audio.fixture.test/lis.wav',
          sections: [{
            section_num: 1,
            title: 'Part 1',
            exercises: [{
              id: 'ex-1',
              exercise_type: 'dictation_gap_fill',
              payload: {
                template_kind: 'summary_completion',
                instruction: 'Complete the summary.',
                questions: [{ q_num: 1, prompt: 'Item 1' }],
                template: { paragraph: 'The meeting room is {{Q1}} today.' },
              },
            }],
          }],
        })),
        post: vi.fn(),
        patch: vi.fn(),
      },
    });

    const view = render(<ListeningTestSession />);
    const input = await screen.findByRole('textbox', { name: 'Answer 1' });
    expectFourExamInputProps(input);

    const block = view.container.querySelector('.ielts-question-block')!;
    const status = within(block as HTMLElement).getByRole('status');
    expect(status.textContent).toBe('');
    expect(view.container.querySelector('.ielts-summary-paragraph [role="status"]')).toBeNull();
    expect(view.container.querySelector('.ielts-summary-paragraph')?.nextElementSibling).toBe(status);

    fireEvent.change(input, { target: { value: 'trường' } });
    expect((input as HTMLInputElement).value).toBe('trường');
    expect(status.textContent).toBe(TELEX_WARNING_TEXT);

    fireEvent.change(input, { target: { value: 'free' } });
    expect(status.textContent).toBe('');
  });

  it('Listening practice run: applies 4 input props and shows role=status Telex hint without disabling check', async () => {
    const TEST_ID = '11111111-1111-4111-8111-111111111101';
    mockSearch = `id=${TEST_ID}`;
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (path: string) => {
          if (path === `/api/listening/tests/${TEST_ID}`) {
            return {
              id: TEST_ID,
              test_id: 'PRAC-GAP-1',
              test_type: 'practice',
              title: 'Practice Gap',
              audio_url: 'https://audio.test/p.mp3',
              audio_duration_seconds: 20,
              sections: [{
                section_num: 1,
                exercises: [{
                  payload: {
                    instruction: 'Write ONE WORD.',
                    questions: [{ q_num: 1, prompt: 'The library opens at ____.' }],
                  },
                }],
              }],
            };
          }
          if (path === `/api/listening/tests/${TEST_ID}/practice-windows`) {
            return { test_id: TEST_ID, windows: { 1: { start: 0, end: 5 } } };
          }
          if (path === `/api/listening/tests/${TEST_ID}/attempts/in-progress`) {
            return { attempt: { attempt_id: 'att-1', started_at: '2026-12-15T00:00:00Z', answers: [] } };
          }
          throw new Error(`Unexpected GET ${path}`);
        }),
        postWith: vi.fn(),
      },
    });

    render(<ListeningPracticeRun />);
    const input = await screen.findByLabelText('Câu trả lời câu 1');
    expectFourExamInputProps(input);

    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    expect(input.nextElementSibling).toBe(status);

    fireEvent.change(input, { target: { value: 'frê' } });
    expect((input as HTMLInputElement).value).toBe('frê');
    expect(status.textContent).toBe(TELEX_WARNING_TEXT);
    expect((screen.getByRole('button', { name: 'Kiểm tra' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.change(input, { target: { value: 'nine' } });
    expect(status.textContent).toBe('');
  });

  it('Shared exam-room GapInput: sets all 4 input props and omits any Telex status hint', () => {
    render(
      <GapInput
        q={1}
        answers={{ 1: 'frê' }}
        onAnswer={() => {}}
        readOnly={false}
        strings={QUESTION_STRINGS_EN}
      />,
    );
    const input = screen.getByRole('textbox');
    expectFourExamInputProps(input);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText(TELEX_WARNING_TEXT)).toBeNull();
  });

  it('keeps ađress and crêpe unchanged in input and submitted payload with conditional Telex notice (no strip-accent instruction)', async () => {
    const TEST_ID = '11111111-1111-4111-8111-111111111102';
    mockSearch = `id=${TEST_ID}`;
    const postWith = vi.fn(async (_path: string, body: { q_num: number; user_answer: string }) => ({
      q_num: body.q_num,
      correct: true,
      canonical_correct: true,
      recorded: true,
      answered_before: false,
    }));
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (path: string) => {
          if (path === `/api/listening/tests/${TEST_ID}`) {
            return {
              id: TEST_ID,
              test_id: 'PRAC-GAP-2',
              test_type: 'practice',
              title: 'Practice Gap Accent Preservation',
              audio_url: 'https://audio.test/p2.mp3',
              audio_duration_seconds: 25,
              sections: [{
                section_num: 1,
                exercises: [{
                  payload: {
                    instruction: 'Write ONE WORD.',
                    questions: [
                      { q_num: 1, prompt: 'Write the ____.' },
                      { q_num: 2, prompt: 'Order a ____.' },
                    ],
                  },
                }],
              }],
            };
          }
          if (path === `/api/listening/tests/${TEST_ID}/practice-windows`) {
            return { test_id: TEST_ID, windows: { 1: { start: 0, end: 5 }, 2: { start: 5, end: 10 } } };
          }
          if (path === `/api/listening/tests/${TEST_ID}/attempts/in-progress`) {
            return { attempt: { attempt_id: 'att-2', started_at: '2026-12-15T00:00:00Z', answers: [] } };
          }
          throw new Error(`Unexpected GET ${path}`);
        }),
        postWith,
      },
    });

    const expectedNotice = 'Nếu bàn phím vừa tự thêm dấu ngoài ý muốn, hãy kiểm tra chế độ gõ trước khi nộp.';
    render(<ListeningPracticeRun />);

    const q1Input = (await screen.findByLabelText('Câu trả lời câu 1')) as HTMLInputElement;
    fireEvent.change(q1Input, { target: { value: 'ađress' } });
    expect(q1Input.value).toBe('ađress');
    const q1Status = screen.getByRole('status');
    expect(q1Status.textContent).toBe(expectedNotice);
    expect(q1Status.textContent).not.toMatch(/không có dấu|tắt đi|hãy tắt|bỏ dấu/i);

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    await screen.findByRole('button', { name: 'Câu tiếp theo →' });
    expect(postWith).toHaveBeenNthCalledWith(
      1,
      '/api/listening/tests/attempts/att-2/check',
      { q_num: 1, user_answer: 'ađress' },
      expect.any(Object),
      { noRedirect: true },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Câu tiếp theo →' }));
    const q2Input = (await screen.findByLabelText('Câu trả lời câu 2')) as HTMLInputElement;
    fireEvent.change(q2Input, { target: { value: 'crêpe' } });
    expect(q2Input.value).toBe('crêpe');
    const q2Status = q2Input.nextElementSibling as HTMLElement;
    expect(q2Status.getAttribute('role')).toBe('status');
    expect(q2Status.textContent).toBe(expectedNotice);
    expect(q2Status.textContent).not.toMatch(/không có dấu|tắt đi|hãy tắt|bỏ dấu/i);

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    await screen.findByRole('button', { name: 'Xem tổng kết →' });
    expect(postWith).toHaveBeenNthCalledWith(
      2,
      '/api/listening/tests/attempts/att-2/check',
      { q_num: 2, user_answer: 'crêpe' },
      expect.any(Object),
      { noRedirect: true },
    );
  });
});
