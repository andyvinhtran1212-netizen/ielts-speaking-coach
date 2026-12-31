import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ListeningSourceBlock } from '@/components/listening-source-block';
import type { ListeningSourceBlockWire } from '@/lib/listening-source-collection-api';

type Native = NonNullable<ListeningSourceBlockWire['native']>;

// Every word, name and drawing below is invented. The rules for the real
// collection run in `publish_private_content.py --check`.
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><title>Invented harbour</title><rect x="4" y="4" width="112" height="72" fill="none" stroke="black"/><text x="20" y="40">A</text></svg>';
const question = (number: number, extra = {}): Native['questions'][number] => ({
  item_id: `sample:q-${number}`, source_display_number: String(number), prompt: `Invented prompt ${number}`, options: [], fields: [], ...extra,
});
const native = (value: Partial<Native>): Native => ({
  title: '', kind: 'questions', text: '', columns: [], rows: [], word_bank: [], figures: [], questions: [], ...value,
});
const figure = { figure_id: 'invented-harbour.svg', svg: SVG, width: 1210, height: 775, alt_vi: 'Sơ đồ bến thuyền bịa' };
const options = [{ id: 'A', label: 'A tin whistle' }, { id: 'B', label: 'A paper lantern' }];

const NATIVES: Record<string, Native> = {
  questions: native({ word_bank: ['Copper', 'Willow'], questions: [question(1, { options }), question(2, { fields: [{ field_id: 'town', prompt: 'Town', word_limit: 2 }, { field_id: 'day', prompt: 'Day', word_limit: null }] })] }),
  passage: native({ kind: 'passage', text: 'Invented passage about a lamp room.', questions: [question(3)] }),
  form: native({ kind: 'form', title: 'Boat club form', rows: [['Name', 'Orlen'], ['Boat', '(4) ____']], questions: [question(4)] }),
  table: native({
    kind: 'table', title: 'Harbour open day', columns: ['Stand', 'Host', 'Tickets', 'Opens'],
    rows: [
      ['Rope corner', 'Orlen', '(1) ____', '9:00'], ['Paper boats', 'Tamsin', '4', '9:30'], ['Net mending', '(2) ____', '2', '10:00'],
      ['Lamp room', 'Bero', '(3) ____', '10:15'], ['Map wall', 'Ilsa', '1', '(4) ____'], ['Knot race', 'Corvin', '6', '11:00'],
      ['Shell desk', '(5) ____', '3', '11:20'], ['Tide clock', 'Maren', '(6) ____', '11:45'], ['Soup tent', 'Doria', '5', '12:00'],
      ['Farewell horn', 'Pell', '0', '13:00'],
    ],
    questions: [1, 2, 3, 4, 5, 6].map((number) => question(number)),
  }),
  vocabulary: native({ kind: 'vocabulary', text: 'harbour, anchor, lantern' }),
  resource: native({ kind: 'resource', text: 'Invented study notes.', figures: [figure] }),
  map: native({ figures: [figure], questions: [question(6, { options }), question(7, { options })] }),
};

function block(kind: string, extra: Partial<ListeningSourceBlockWire> = {}): ListeningSourceBlockWire {
  return {
    block_id: `sample:${kind}`, part_id: 'sample:part-1', kind: 'short_answer', instruction: { source_en: 'Complete the notes.', student_vi: 'Nghe rồi điền vào chỗ trống.' },
    item_ids: [], source_question_numbers: [], shared_options: [], description: 'Khối bịa', display_kind: 'practice', study_available: false,
    images: [{ asset_id: 'archival-crop', url: '/NEVER_DISPLAY_PDF.png', width: 100, height: 100, alt_vi: 'Never display' }],
    native: NATIVES[kind], ...extra,
  } as ListeningSourceBlockWire;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each(Object.keys(NATIVES))('renders a %s block as native text, rows and passive SVG without a PDF crop', (kind) => {
  const value = NATIVES[kind];
  const view = render(<ListeningSourceBlock block={block(kind)} />);
  expect(view.container.querySelectorAll('.source-native__questions>li')).toHaveLength(value.questions!.length);
  expect(view.container.querySelectorAll('tbody>tr')).toHaveLength(value.rows!.length);
  if (value.text) expect(view.container.textContent).toContain(value.text);
  for (const word of value.word_bank!) expect(screen.getByText(word)).toBeTruthy();
  expect(view.container.querySelectorAll('figure')).toHaveLength(value.figures!.length);
  for (const image of view.container.querySelectorAll('img')) expect(image.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
  expect(view.container.innerHTML).not.toContain('NEVER_DISPLAY_PDF');
});

it('keeps every table row, fixed source values and separate blank numbers in a native table', () => {
  const view = render(<ListeningSourceBlock block={block('table')} />);
  expect(screen.getByRole('columnheader', { name: 'Stand' })).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: 'Opens' })).toBeTruthy();
  expect(view.container.querySelectorAll('tbody tr')).toHaveLength(10);
  expect(screen.getByRole('cell', { name: 'Tamsin' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: '(6) ____' })).toBeTruthy();
  expect(view.container.querySelectorAll('.source-native__questions>li')).toHaveLength(6);
  expect(view.container.querySelectorAll('input,textarea')).toHaveLength(0);
});

it('keeps authored map geometry and keyboard zoom while rendering SVG in an image context', () => {
  const view = render(<ListeningSourceBlock block={block('map')} />);
  const image = view.container.querySelector('img')!;
  expect(decodeURIComponent(image.getAttribute('src')!.split(',').slice(1).join(','))).toBe(SVG);
  expect(image.getAttribute('width')).toBe('1210');
  const showModal = vi.fn();
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { value: showModal, configurable: true });
  fireEvent.click(screen.getByRole('button', { name: 'Phóng to ảnh đề' }));
  expect(showModal).toHaveBeenCalled();
  delete (HTMLDialogElement.prototype as unknown as { showModal?: unknown }).showModal;
  expect(screen.getByRole('slider', { hidden: true }).getAttribute('max')).toBe('250');
  expect(view.container.querySelector('svg')).toBeNull();
});

it('avoids repeated question content in the persisted player and reports missing native data without a crop', () => {
  const view = render(<ListeningSourceBlock block={block('table')} showQuestions={false} />);
  expect(screen.getByRole('table')).toBeTruthy();
  expect(view.container.querySelector('.source-native__questions')).toBeNull();
  view.rerender(<ListeningSourceBlock block={block('table', { native: null })} />);
  expect(screen.getByRole('alert').textContent).toContain('Chưa có bản trình bày chữ và hình');
  expect(view.container.querySelector('img')).toBeNull();
});

it('renders authorized GPT images with zoom and shows unavailable images without displaying archival crops', () => {
  const figureless = { ...NATIVES.map, figures: [] };
  const view = render(<ListeningSourceBlock block={block('map', { native: figureless, images: [{ asset_id: 'gpt-v1:figure.svg', url: 'https://private.example/generated.png', width: 1536, height: 1024, alt_vi: 'Các lựa chọn A–D', expires_in: 7200 }] })} showQuestions={false} />);
  expect(view.container.querySelector('img')?.src).toBe('https://private.example/generated.png');
  expect(view.container.querySelector('dialog')).toBeTruthy();
  expect(view.container.textContent).not.toContain('Mô tả đề bằng chữ');
  view.rerender(<ListeningSourceBlock block={block('map', { native: figureless, images: [{ asset_id: 'gpt-v1:missing.svg', url: '', width: 1536, height: 1024, alt_vi: 'Unavailable figure', expires_in: 7200 }] })} />);
  expect(view.container.querySelector('img')).toBeNull();
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Chưa tải được hình đề');
  expect(view.container.innerHTML).not.toContain('NEVER_DISPLAY_PDF');
});
