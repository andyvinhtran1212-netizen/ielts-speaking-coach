// READING-EVIDENCE-TOUCH-1: the passage evidence of a Reading correction can be saved without a mouse.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ value: { status: 'signed-in', user: { id: 'owner', email: 'hv@example.test' } } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { REVIEW_V2_ON, ReviewV2Context } from '@/components/review-v2/review-v2-context';

const TEXT = [
  'The makers shared one long room.',
  'They divided the rent between them.',
  'word '.repeat(200).trim(),
];
const explanation = { item: { answer: { canonical: 'room' } }, explanation: { why_correct: 'x' }, correction_flow: {} };
const review = {
  attempt_id: 'att-1', status: 'submitted', test_id: 'rd', title: 'Hand-made goods', score: 0, max_score: 2,
  band_estimate: null, skill_breakdown: {}, my_flagged_q_nums: [],
  passages: [{ passage_order: 1, title: 'Source', body_markdown: TEXT.join('\n\n'), translation_vi: 'Bản dịch.' }],
  review: [1, 2].map((q_num) => ({
    q_num, passage_order: 1, correct: false, question_type: 'short_answer', prompt: `Prompt ${q_num}`,
    user_answer: 'homes', expected: 'room', web_explanation_object: explanation,
  })),
};

let post: ReturnType<typeof vi.fn>;
beforeEach(() => {
  post = vi.fn(async (_path: string, body: any) => ({
    state: body.event_name === 'evidence_attempt_submitted' ? 'EVIDENCE_ATTEMPTED' : 'RESULT_ONLY',
  }));
  Object.assign(window, {
    api: {
      getWith: vi.fn(async (path: string) => (path.includes('/attempts/') ? structuredClone(review) : { notes: [] })),
      patchWith: vi.fn(), postWith: vi.fn(async () => ({})), post,
    },
    marked: { parse: (text: string) => text }, DOMPurify: { sanitize: (html: string) => html },
    renderMarkdown: (text: string) => text.split('\n\n').map((part) => `<p>${part}</p>`).join(''),
    AverFeedback: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
    aver: { reportError: vi.fn() },
  });
  Element.prototype.scrollIntoView = vi.fn();
  window.history.replaceState(null, '', '/reading/review?attempt_id=att-1');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.getSelection()?.removeAllRanges(); window.history.replaceState(null, '', '/'); });

const card = (n: number) => document.getElementById(`reading-review-q-${n}`)!;
const paragraph = (n: number) => document.querySelectorAll('.rr-passage__body p')[n - 1]!;
const use = () => screen.getByRole('button', { name: 'Dùng đoạn này' }) as HTMLButtonElement;
const evidence = (n: number) => card(n).querySelector('.wex-selection p')?.textContent ?? null;

async function waitFor(n: number) {
  if (!card(n).querySelector('.wex-panel')) fireEvent.click(within(card(n)).getByRole('button', { name: new RegExp(`Câu ${n}`) }));
  fireEvent.click(await within(card(n)).findByRole('button', { name: 'Bôi chọn trong bài đọc' }));
  await settle();
}
/** jsdom reports a selection change in a later task. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
async function select(from: Element, start: number, to: Element = from, end = to.textContent!.length) {
  const text = (el: Element) => el.firstChild ?? el;
  window.getSelection()!.setBaseAndExtent(text(from), start, text(to), end);
  await settle();
}
const clear = async () => { window.getSelection()!.removeAllRanges(); await settle(); };
const pointer = (type: string, pointerType: string, target: Element = document.body) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  act(() => { target.dispatchEvent(event); });
};

for (const v2 of [false, true]) {
  describe(v2 ? 'new page' : 'old page', () => {
    beforeEach(async () => {
      render(v2 ? <ReviewV2Context.Provider value={REVIEW_V2_ON}><ReadingReviewWorkspace /></ReviewV2Context.Provider> : <ReadingReviewWorkspace />);
      await screen.findByText('Prompt 1');
      await screen.findByText(TEXT[0]!);
      await waitFor(1);
    });

    it('finger: the last valid text is saved even when the tap dropped the selection first', async () => {
      expect(use().disabled).toBe(true);
      pointer('pointerdown', 'touch', paragraph(1));
      await select(paragraph(1), 0);
      expect(use().disabled).toBe(false);
      await select(paragraph(2), 0);
      await clear();
      expect(screen.getByText(`“${TEXT[1]}”`)).toBeTruthy();

      fireEvent.click(use());
      expect(evidence(1)).toBe(`Passage 1, đoạn 2: “${TEXT[1]}”`);
      expect(screen.queryByRole('button', { name: 'Dùng đoạn này' })).toBeNull();
      await settle();
      expect(document.activeElement?.textContent).toBe('Bôi chọn trong bài đọc');

      fireEvent.click(within(card(1)).getByRole('button', { name: 'Chốt và tiếp tục' }));
      await settle();
      const sent = post.mock.calls.map(([, body]) => body).find((body) => body.event_name === 'evidence_attempt_submitted');
      expect(sent.payload.evidence_selection).toEqual({ kind: 'reading_text', passage_order: 1, paragraph_index: 2, selected_text: TEXT[1] });
    });

    it('a tap that sends a made-up mouseup saves nothing by itself', async () => {
      pointer('pointerdown', 'touch', paragraph(1));
      const held = paragraph(1);
      await select(held, 0);
      expect(held.isConnected).toBe(true);
      expect(window.getSelection()!.toString()).toBe(TEXT[0]);
      fireEvent.mouseUp(held);
      expect(evidence(1)).toBeNull();
      expect(use().disabled).toBe(false);
    });

    it('7 characters, more than 800, or text outside the passage: no button; 8 is enough', async () => {
      await select(paragraph(1), 0, paragraph(1), 8);
      expect(use().disabled).toBe(false);
      await select(paragraph(1), 0, paragraph(1), 7);
      expect(use().disabled).toBe(true);
      await select(paragraph(3), 0, paragraph(3), 801);
      expect(use().disabled).toBe(true);
      expect([...document.querySelectorAll('#rr-passage-pane [role=status]')].map((el) => el.textContent)).toEqual(['Đoạn này dài quá. Chỉ chọn 1–3 câu.']);
      await select(paragraph(1), 0);
      expect(use().disabled).toBe(false);
      await select(paragraph(1), 0, screen.getByText('Prompt 2'));
      expect(use().disabled).toBe(true);
    });

    it('mouse: letting go saves once, and the button stays off while dragging', async () => {
      pointer('pointerdown', 'mouse', paragraph(1));
      await select(paragraph(1), 0);
      expect(use().disabled).toBe(true);
      fireEvent.mouseUp(paragraph(1));
      expect(evidence(1)).toBe(`Passage 1, đoạn 1: “${TEXT[0]}”`);
      expect(window.getSelection()!.toString()).toBe('');
      expect(document.querySelector('.rr-evidence-instruction')).toBeNull();
    });

    it.each(['mouseup', 'pointercancel'])('mouse let go outside the passage (%s): the button offers the text', async (end) => {
      pointer('pointerdown', 'mouse', paragraph(1));
      await select(paragraph(1), 0);
      pointer(end, 'mouse', document.body);
      expect(evidence(1)).toBeNull();
      expect(use().disabled).toBe(false);
    });

    it('another question, or the translation, never gets the text picked before', async () => {
      await select(paragraph(1), 0);
      expect(use().disabled).toBe(false);
      await waitFor(2);
      expect(use().disabled).toBe(true);
      expect(window.getSelection()!.toString()).toBe('');

      await select(paragraph(2), 0);
      fireEvent.click(screen.getByRole('button', { name: 'Bài dịch' }));
      expect(screen.queryByRole('button', { name: 'Dùng đoạn này' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Văn bản gốc' }));
      await settle();
      expect(use().disabled).toBe(true);
      expect(evidence(1)).toBeNull();
      expect(evidence(2)).toBeNull();
    });
  });
}
