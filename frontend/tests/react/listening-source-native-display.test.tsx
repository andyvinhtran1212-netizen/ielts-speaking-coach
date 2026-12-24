import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ListeningSourceBlock } from '@/components/listening-source-block';
import type { ListeningSourceBlockWire } from '@/lib/listening-source-collection-api';

const content = JSON.parse(readFileSync('../backend/content/listening/80-days-native-v1.json', 'utf8'));
const bindings = JSON.parse(readFileSync('../backend/tests/fixtures/listening_source_round1/native-presentation-bindings.json', 'utf8')).blocks;
function block(id: string): ListeningSourceBlockWire { return { ...bindings[id], images: [{ asset_id: 'archival-crop', url: '/NEVER_DISPLAY_PDF.png', width: 100, height: 100, alt_vi: 'Never display' }], native: content.blocks[id].presentation }; }
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

// One test per practice day: rendering all 453 blocks in a single test outlasted its 5 s limit on a busy machine.
const blocksByDay = Map.groupBy(Object.entries(content.blocks) as Array<[string, any]>, ([id]) => id.split(':').slice(0, 2).join(':'));

it.each([...blocksByDay.keys()])('renders every source block of %s as native text, rows and passive SVG without a PDF crop', (day) => {
  for (const [id, value] of blocksByDay.get(day)!) {
    const native = (value as { presentation: ListeningSourceBlockWire['native'] }).presentation!;
    const view = render(<ListeningSourceBlock block={{ block_id: id, part_id: id, kind: 'native', instruction: {}, item_ids: [], source_question_numbers: [], shared_options: [], description: '', display_kind: 'practice', study_available: false, images: [{ asset_id: 'archival', url: '/NEVER_DISPLAY_PDF.png', width: 100, height: 100, alt_vi: 'Archival crop', expires_in: 7200 }], native }} />);
    expect(view.container.querySelectorAll('.source-native__questions>li')).toHaveLength(native.questions?.length || 0);
    expect(view.container.querySelectorAll('tbody>tr')).toHaveLength(native.rows?.length || 0);
    for (const image of view.container.querySelectorAll('img')) expect(image.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    view.unmount();
  }
});

it('covers the whole collection: 1676 questions and 32 figures', () => {
  const natives = [...blocksByDay.values()].flat().map(([, value]) => value.presentation);
  expect(natives.reduce((sum, native) => sum + (native.questions?.length || 0), 0)).toBe(1676);
  expect(natives.reduce((sum, native) => sum + (native.figures?.length || 0), 0)).toBe(32);
});

it('keeps all10 Festival rows, fixed source values and separate blank numbers in a native table', () => {
  const view = render(<ListeningSourceBlock block={block('80-days:day-55:table_completion:block-1')} />);
  expect(screen.getByRole('columnheader', { name: 'Stage' })).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: 'Time' })).toBeTruthy();
  expect(view.container.querySelectorAll('tbody tr')).toHaveLength(10);
  expect(screen.getByRole('cell', { name: 'Claude and Jacques' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: '(6) ____' })).toBeTruthy();
  expect(view.container.querySelectorAll('.source-native__questions>li')).toHaveLength(6);
  expect(view.container.querySelectorAll('input,textarea')).toHaveLength(0);
});

it('keeps authored map geometry and keyboard zoom while rendering SVG in an image context', () => {
  const id = '80-days:day-35:part-2:block-1';
  const view = render(<ListeningSourceBlock block={block(id)} />);
  const svg = content.blocks[id].presentation.figures[0].svg;
  const image = view.container.querySelector('img')!;
  expect(decodeURIComponent(image.getAttribute('src')!.split(',').slice(1).join(','))).toBe(svg);
  expect(image.getAttribute('width')).toBe(String(content.blocks[id].presentation.figures[0].width));
  const showModal = vi.fn();
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { value: showModal, configurable: true });
  fireEvent.click(screen.getByRole('button', { name: 'Phóng to ảnh đề' }));
  expect(showModal).toHaveBeenCalled();
  delete (HTMLDialogElement.prototype as unknown as { showModal?: unknown }).showModal;
  expect(screen.getByRole('slider', { hidden: true }).getAttribute('max')).toBe('250');
  expect(view.container.querySelector('svg')).toBeNull();
});

it('avoids repeated question content in the persisted player and reports missing native data without a crop', () => {
  const source = block('80-days:day-55:table_completion:block-1');
  const view = render(<ListeningSourceBlock block={source} showQuestions={false} />);
  expect(screen.getByRole('table')).toBeTruthy();
  expect(view.container.querySelector('.source-native__questions')).toBeNull();
  view.rerender(<ListeningSourceBlock block={{ ...source, native: null }} />);
  expect(screen.getByRole('alert').textContent).toContain('Chưa có bản trình bày chữ và hình');
  expect(view.container.querySelector('img')).toBeNull();
});

it('renders authorized GPT images with zoom and shows unavailable images without displaying archival crops', () => {
  const source = block(Object.keys(bindings)[0]);
  const view = render(<ListeningSourceBlock block={{ ...source, native: { ...source.native!, figures: [] }, images: [{ asset_id: 'gpt-v1:figure.svg', url: 'https://private.example/generated.png', width: 1536, height: 1024, alt_vi: 'Các lựa chọn A–D' }] }} showQuestions={false} />);
  expect(view.container.querySelector('img')?.src).toBe('https://private.example/generated.png');
  expect(view.container.querySelector('dialog')).toBeTruthy();
  expect(view.container.textContent).not.toContain('Mô tả đề bằng chữ');
  view.rerender(<ListeningSourceBlock block={{ ...source, native: { ...source.native!, figures: [] }, images: [{ asset_id: 'gpt-v1:missing.svg', url: '', width: 1536, height: 1024, alt_vi: 'Unavailable figure' }] }} />);
  expect(view.container.querySelector('img')).toBeNull();
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Chưa tải được hình đề');
  expect(view.container.innerHTML).not.toContain('NEVER_DISPLAY_PDF');
});
