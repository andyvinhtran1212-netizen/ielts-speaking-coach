import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ReviewContextNotice, ReviewQuestionContext } from '@/components/review-attempt-context';
import { normalizeReadingReview } from '@/lib/reading-review-model.mjs';
import { normalizeListeningReview } from '@/lib/listening-review-model.mjs';
import l025 from '../fixtures/listening-review-l025-map.json';
import revisedContexts from '../fixtures/reading-mock-repair-contexts.json';
afterEach(cleanup);
it.each(revisedContexts.cases)('renders numbered blanks in the actual authored context of $test_id without changing its data', ({ context }) => {
  const original = JSON.stringify(context);
  const sourceMarkers = [...original.matchAll(/\{\{\s*(\d{1,3})\s*\}\}/g)].map(match => Number(match[1]));
  const view = render(<ReviewQuestionContext value={context} />);
  expect(view.container.textContent).not.toMatch(/\{\{\s*\d+\s*\}\}/);
  for (const qNum of new Set(sourceMarkers)) {
    expect(screen.getAllByLabelText(`Chỗ trống câu ${qNum}`).length).toBeGreaterThan(0);
  }
  const template = context.template as Record<string, any>;
  if (Array.isArray(template.rows?.[0])) {
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(template.rows.length + (template.headers?.length ? 1 : 0));
    expect(view.container.querySelector('.review-context-template > p')).toBeNull();
  }
  expect(view.container.querySelector('input,select,textarea')).toBeNull();
  expect(JSON.stringify(context)).toBe(original);
});
it('keeps table source content once, marks blanks in nested text, and escapes hostile text', () => {
  const context = { template: {
    heading: 'Heading {{1}}', summary_text: 'Section | Comment\n--- | ---\nWebsite | allowed businesses to {{1}} information regularly; <img src=x onerror=alert(1)> {{ 2 }}', headers: ['Section', 'Comment'],
    rows: [['Website', ['allowed businesses to {{1}} information regularly', '<img src=x onerror=alert(1)> {{ 2 }}']]],
    groups: [{ heading_segments: ['Group {{3}}'], items: [{ prefix: 'From {{4}}', suffix: 'toward {{5}}' }] }],
    steps: [{ label: 'Stage {{6}}', text: 'Through {{7}}', segments: ['Past {{8}}'] }],
  } };
  const { container } = render(<ReviewQuestionContext value={context} />);
  expect(container.querySelector('.review-context-template > p')).toBeNull();
  expect(screen.getAllByText(/allowed businesses to/)).toHaveLength(1);
  expect(container.textContent).not.toContain('{{');
  for (let qNum = 1; qNum <= 8; qNum++) expect(screen.getAllByLabelText(`Chỗ trống câu ${qNum}`).length).toBeGreaterThan(0);
  expect(screen.getByText(/<img src=x onerror=alert\(1\)>/)).toBeTruthy();
  expect(container.querySelector('img')).toBeNull();
});
it('retains an authored description alongside structured table cells', () => {
  render(<ReviewQuestionContext value={{ template: { summary_text: 'Read the table below before completing {{1}}.', headers: ['Place', 'Comment'], rows: [['Library', 'arrival at {{1}}']] } }} />);
  expect(screen.getByText(/Read the table below before completing/)).toBeTruthy();
  expect(screen.getAllByLabelText('Chỗ trống câu 1')).toHaveLength(2);
});
it.each([
  { summary: 'Independent instruction before table.\n\n| Item | Result |\n| --- | --- |\n| A | {{1}} |', before: 'Independent instruction before table.', after: '' },
  { summary: '| Item | Result |\n| --- | --- |\n| A | {{1}} |\n\nIndependent qualification after table.', before: '', after: 'Independent qualification after table.' },
  { summary: 'Independent instruction.\n\n| Item | Result |\n| --- | --- |\n| A | {{1}} |\n\nIndependent exception.', before: 'Independent instruction.', after: 'Independent exception.' },
  { summary: '| Item | Result |\n| --- | --- |\n| A | {{1}} |', before: '', after: '' },
])('preserves independent prose in source order around a proven duplicate table: $summary', ({ summary, before, after }) => {
  const context = { template: { headers: ['Item', 'Result'], rows: [['A', '{{1}}']], summary_text: summary } };
  const original = JSON.stringify(context);
  const { container } = render(<ReviewQuestionContext value={context} />);
  const table = screen.getByRole('table');
  expect(screen.getAllByRole('table')).toHaveLength(1);
  expect(screen.getAllByLabelText('Chỗ trống câu 1')).toHaveLength(1);
  if (before) {
    const prose = screen.getByText(before, { exact: true });
    expect(prose.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  if (after) {
    const prose = screen.getByText(after, { exact: true });
    expect(table.compareDocumentPosition(prose) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(container.querySelectorAll('.review-context-template > p')).toHaveLength(Number(Boolean(before)) + Number(Boolean(after)));
  expect(container.textContent).not.toContain('{{');
  expect(JSON.stringify(context)).toBe(original);
});
it.each([
  { summary: '| Item | Result |\n| --- | --- |\n| A | {{1}} |', headers: [], rows: [] },
  { summary: '| Item | Result |\n| A | {{1}} |', headers: ['Item', 'Result'], rows: [['A', '{{1}}']] },
  { summary: '| Item | Result |\n| --- | --- |\n| Different item | {{1}} |', headers: ['Item', 'Result'], rows: [['A', '{{1}}']] },
  { summary: '| Item | Result |\n| --- | --- |\n| A | {{1}} |', headers: ['Item', 'Result'], rows: [['A', { text: '{{1}}' }]] },
])('retains summary content when duplicate equivalence cannot be established: $summary', ({ summary, headers, rows }) => {
  const { container } = render(<ReviewQuestionContext value={{ template: { summary_text: summary, headers, rows } }} />);
  const prose = container.querySelector('.review-context-template > p')!;
  expect(prose).toBeTruthy();
  expect(prose.textContent).toContain(summary.split('{{1}}')[0]);
  expect(within(prose as HTMLElement).getByLabelText('Chỗ trống câu 1')).toBeTruthy();
});
it('hides normal provenance and keeps only warning notices', () => {
  const view = render(<ReviewContextNotice value={{ provenance: 'submission_snapshot', possibly_changed: false }} />);
  expect(view.container.textContent).toBe('');
  expect(screen.queryByRole('status')).toBeNull();

  view.rerender(<ReviewContextNotice value={{ provenance: 'verified_original_revision', possibly_changed: false }} />);
  expect(view.container.textContent).toBe('');
  expect(screen.queryByRole('status')).toBeNull();

  view.rerender(<ReviewContextNotice value={{ provenance: 'submission_snapshot', possibly_changed: true }} />);
  expect(screen.getByRole('status').textContent).toContain('có thể khác đề khi bạn làm bài.');

  view.rerender(<ReviewContextNotice value={{ provenance: 'current_content_fallback', possibly_changed: false }} />);
  expect(screen.getByRole('status').textContent).toContain('có thể khác đề khi bạn làm bài.');

  view.rerender(<ReviewContextNotice value={{ provenance: 'unavailable', possibly_changed: false }} />);
  expect(screen.getByRole('status').textContent).toContain('Chưa khôi phục được');
});
it('renders the frozen heading bank and authored table/flow context without answer-key reconstruction or editable inputs', () => {
  const value = { instruction: 'Choose the correct heading.', options: [{ label: 'i', text: 'Original heading' }, { label: 'ii', text: 'Different original heading' }], paragraph_labels: ['A', 'B'],
    template: { heading: 'Original context', headers: ['Place', 'Arrival'], rows: [['Library', [{ prefix: 'Arrive at', q_num: 1, suffix: 'pm' }]]], steps: [{ text: 'First original step' }, { prefix: 'Go to', q_num: 2 }] },
    response_policy: { accepted_answers: ['PRIVATE_KEY_NEVER_RENDER'] }, context_provenance: { options: 'submission_snapshot' } };
  const { container } = render(<ReviewQuestionContext value={value} />);
  expect(screen.getByText('Original heading')).toBeTruthy(); expect(screen.getByText(/Arrive at/)).toBeTruthy();
  expect(screen.getByText('[Câu 1]')).toBeTruthy(); expect(screen.getByText('First original step')).toBeTruthy();
  expect(within(screen.getByRole('table')).getAllByRole('cell')).toHaveLength(2);
  expect(container.querySelector('input,select,textarea')).toBeNull(); expect(container.textContent).not.toContain('PRIVATE_KEY_NEVER_RENDER');
});
it('a saved empty bank stays empty, and image context retains its authored identity', () => {
  const { container } = render(<ReviewQuestionContext value={{ options: [], image_url: 'https://fixture.test/frozen-map.png', image_alt: 'Original map', context_provenance: { options: 'submission_snapshot' } }} />);
  expect(screen.getByRole('img', { name: 'Original map' }).getAttribute('src')).toBe('https://fixture.test/frozen-map.png');
  expect(container.querySelector('ul')).toBeNull();
});
it('both review normalizers retain top-level and per-field provenance and empty frozen context', () => {
  const context_source = { provenance: 'submission_snapshot', possibly_changed: false, paper_revision: 7 };
  const item = { q_num: 1, correct: false, passage_order: 1, question_context: { options: [], context_provenance: { options: 'submission_snapshot' } } };
  const reading = normalizeReadingReview({ status: 'submitted', attempt_id: 'a', score: 0, max_score: 1, context_source, passages: [{ passage_order: 1 }], review: [item] });
  const listening = normalizeListeningReview({ status: 'submitted', attempt_id: 'a', score: 0, max_score: 1, context_source, sections: [{ section_num: 1 }], review: [item] });
  for (const result of [reading, listening]) {
    expect(result.contextSource).toEqual(context_source); expect(result.review[0].question_context.options).toEqual([]);
    expect(result.review[0].question_context.context_provenance.options).toBe('submission_snapshot');
  }
});
it('renders the persisted L025 authored A–H bank and map through the native review context', () => {
  const result = normalizeListeningReview({ preview: true, status: 'submitted', score: null, max_score: 1,
    sections: [{ section_num: 2 }], review: [{ q_num: 16, correct: false, question_context: l025.expected_context }] });
  const { container } = render(<ReviewQuestionContext value={result.review[0].question_context} />);
  const bank = screen.getByRole('list');
  expect(within(bank).getAllByRole('listitem').map(item => item.textContent?.trim())).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  const image = screen.getByRole('img', { name: 'Sơ đồ của câu hỏi' });
  expect(image.getAttribute('src')).toBe(`data:image/svg+xml;utf8,${encodeURIComponent(l025.authored_question.payload.map_svg)}`);
  expect(container.querySelector('svg')).toBeNull();
  expect(container.textContent).not.toContain('SmartCity Expo venue');
  expect(container.textContent).not.toContain('AI Image Generation');
  expect(container.querySelector('input,select,textarea')).toBeNull();
});
it('keeps authored inline SVG inert and preserves the existing image URL and heading fallback', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><text>Map</text></svg>';
  const view = render(<ReviewQuestionContext value={{ map_svg: svg, template: { heading: 'Original map' } }} />);
  expect(screen.getByRole('img', { name: 'Original map' }).getAttribute('src')).toBe(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`);
  expect(view.container.querySelector('svg,script')).toBeNull();
  view.rerender(<ReviewQuestionContext value={{ map_svg: '', map_image_url: 'https://fixture.test/map.png', image_alt: 'Authored map' }} />);
  expect(screen.getByRole('img', { name: 'Authored map' }).getAttribute('src')).toBe('https://fixture.test/map.png');
});
// PC-J211 — Listening mcq_multi rows carry the question in payload.instruction (the test player renders
// only the instruction for mcq_multi) and again in the per-question prompt; the review card already shows
// the prompt, so its context must not repeat it. Shape from staging ILR-LIS-CAM-B20-T4 Q21 (exercise 728216be).
const b20t4Q21 = {
  prompt: 'Which TWO benefits for children of learning to write did BOTH students find surprising?',
  context: { instruction: 'Choose TWO letters, A–E.\nWhich TWO benefits for children of learning to write did BOTH students find surprising?',
    options: [{ label: 'A', text: 'improved fine motor skills' }, { label: 'C', text: 'improved concentration' }] },
};
it('does not repeat the card prompt inside the instruction context (PC-J211 B20-T4 Q21–22)', () => {
  const { container } = render(<ReviewQuestionContext value={b20t4Q21.context} prompt={b20t4Q21.prompt} />);
  expect(container.textContent).toContain('Choose TWO letters, A–E.');
  expect(container.textContent).not.toContain('Which TWO benefits');
  expect(screen.getByText(/improved concentration/)).toBeTruthy();
});
it('drops a repeated line even when the stored prompt still carries a second paraphrase line, and keeps distinct lines', () => {
  const prompt = `${b20t4Q21.prompt}\nWhich TWO benefits did both students find surprising?`;
  const { container } = render(<ReviewQuestionContext value={{ instruction: `Choose TWO letters, A–E.\n  which two BENEFITS for children of learning to write did both students find surprising?  \nNB Choose carefully.` }} prompt={prompt} />);
  expect(container.textContent).toContain('Choose TWO letters, A–E.');
  expect(container.textContent).toContain('NB Choose carefully.');
  expect(container.textContent).not.toMatch(/which two benefits/i);
});
it('keeps the instruction unchanged without a prompt or when nothing repeats', () => {
  const instruction = 'Choose TWO letters, A–E.\nWhich TWO benefits for children of learning to write did BOTH students find surprising?';
  const bare = render(<ReviewQuestionContext value={{ instruction }} />);
  expect(bare.container.textContent).toContain('Which TWO benefits for children');
  cleanup();
  const other = render(<ReviewQuestionContext value={{ instruction }} prompt="For children with dyspraxia, which TWO problems are EASIEST to correct?" />);
  expect(other.container.textContent).toContain('Which TWO benefits for children');
});
it('renders no empty instruction paragraph when the instruction is only the prompt', () => {
  const { container } = render(<ReviewQuestionContext value={{ instruction: b20t4Q21.prompt }} prompt={b20t4Q21.prompt} />);
  expect(container.querySelector('.review-question-context')).toBeNull();
});
