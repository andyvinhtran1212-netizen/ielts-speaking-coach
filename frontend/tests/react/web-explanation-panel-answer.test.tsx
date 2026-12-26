import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { WebExplanationPanel } from '@/components/web-explanation-panel';

afterEach(cleanup);

// The importer overrides item.answer without rewriting the authored
// answer_summary. Invented keys, one per answer shape the real overrides use.
const cases: [string, string, string, { canonical: string; accepted_forms: string[] }][] = [
  ['number with unit', 'forty percent', '40% / 40 percent / 40',
    { canonical: '40%', accepted_forms: ['40%', '40 percent', '40'] }],
  ['word swapped for a digit', 'two weeks', '2 weeks',
    { canonical: '2 weeks', accepted_forms: ['2 weeks'] }],
  ['clock time', 'nine pm', '9 / 9 pm / 9 p.m.',
    { canonical: '9', accepted_forms: ['9', '9 pm', '9 p.m.'] }],
  ['date', '4(th) May', '4 May / 4th May / 04/05',
    { canonical: '4 May', accepted_forms: ['4 May', '4th May', '04/05'] }],
  ['currency', 'three hundred', '300 / £300',
    { canonical: '300', accepted_forms: ['300', '£300'] }],
];

function adjudicatedObject([name, staleAnswer, , answer]: (typeof cases)[number]) {
  return {
    object_id: `test-object-${name.replaceAll(' ', '-')}`,
    item: { answer },
    audit: { release_adjudication: { override_version: 'test-overrides/1.0' } },
    explanation: { answer_summary: `Đáp án chuẩn: ${staleAnswer}.` },
  };
}

function renderPanel(object: unknown, correctionRequired = false) {
  return render(<WebExplanationPanel object={object} skill="listening" attemptId={null}
    questionNumber={1} persistenceEnabled={false} correctionRequired={correctionRequired} />);
}

it.each(cases)('%s displays the adjudicated key instead of stale prose', (...row) => {
  const [, staleAnswer, expected] = row;
  const { container } = renderPanel(adjudicatedObject(row));
  expect(container.querySelector('.wex-answer > p')?.textContent).toBe(expected);
  expect(container.querySelectorAll('.wex-answer > span')).toHaveLength(1);
  expect(container.textContent).not.toContain(`Đáp án chuẩn: ${staleAnswer}.`);
});

it('puts canonical first, removes duplicate/empty forms and preserves answer text verbatim', () => {
  const { container } = renderPanel({
    item: { answer: { canonical: 'speaker notes', accepted_forms: ['notes', 'speaker notes', '', null, 'notes'] } },
    explanation: { answer_summary: 'outdated answer' },
  });
  expect(container.querySelector('.wex-answer > p')?.textContent).toBe('speaker notes / notes');
});

it.each([
  [{ canonical: 'A' }, 'A'],
  [{ accepted_forms: ['B', 'C'] }, 'B / C'],
  [{ canonical: 'A', accepted_forms: 'stale string' }, 'A'],
  [undefined, 'Chưa có đáp án chuẩn.'],
])('handles partial structured answers without reverting to prose: %j', (answer, expected) => {
  const { container } = renderPanel({ item: { answer }, explanation: { answer_summary: 'outdated answer' } });
  expect(container.querySelector('.wex-answer > p')?.textContent).toBe(expected);
  expect(container.textContent).not.toContain('outdated answer');
});

it('keeps the key hidden until the full explanation opens in the correction flow', async () => {
  const { container } = renderPanel(adjudicatedObject(cases[0]), true);
  expect(container.querySelector('.wex-answer')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Tôi chưa tìm được' }));
  fireEvent.click(screen.getByRole('button', { name: 'Chốt và tiếp tục' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Xem vị trí nguồn' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Mở gợi ý quyết định' }));
  const reveal = await screen.findByRole('button', { name: 'Mở lời giải đầy đủ' });
  expect(container.querySelector('.wex-answer')).toBeNull();
  fireEvent.click(reveal);
  await screen.findByText('Đáp án chuẩn');
  expect(container.querySelector('.wex-answer > p')?.textContent).toBe(cases[0][2]);
});

it.each([
  ['cambridge-20-test-1-listening-q24', ['A', 'C'], 'A, C'],
  ['cambridge-13-test-3-listening-q20', ['B', 'D'], 'B, D'],
])('%s joins an unordered_set ("choose TWO") key with commas, not alternatives', (objectId, letters, expected) => {
  const { container } = renderPanel({
    object_id: objectId,
    item: { answer: { canonical: letters, accepted_forms: letters, comparison_mode: 'unordered_set' } },
    explanation: { answer_summary: 'outdated answer' },
  });
  expect(container.querySelector('.wex-answer > p')?.textContent).toBe(expected);
});

it.each([
  [{ canonical: ['colour', 'color'], accepted_forms: ['color'], comparison_mode: 'any_of' }, 'colour / color'],
  [{ canonical: ['A', ['B', '', null]], comparison_mode: 'any_of' }, 'A / B'],
  [{ canonical: ['A', 'C'], comparison_mode: 'unordered_set' }, 'A, C'],
])('flattens an array canonical key like backend _flat(): %j', (answer, expected) => {
  const { container } = renderPanel({ item: { answer }, explanation: { answer_summary: 'outdated answer' } });
  expect(container.querySelector('.wex-answer > p')?.textContent).toBe(expected);
});
