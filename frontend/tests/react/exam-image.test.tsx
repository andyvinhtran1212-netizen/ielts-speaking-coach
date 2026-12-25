// EXAM-IMAGE-LOAD-FAIL-1: a picture in a paper that does not load says so and can be loaded again.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ExamImage, ExamImageProvider, type ExamImageRefresh } from '@/components/exam-room/exam-image';

afterEach(cleanup);

const FAILED = 'This picture did not load.';
const STILL = 'This picture still did not load. Check your connection, then try again.';
const tag = () => document.querySelector('img');
const button = () => screen.getByRole('button', { name: 'Load the picture again' }) as HTMLButtonElement;
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((yes) => { resolve = yes; }); return { promise, resolve }; }
function draw(props: { refresh?: ExamImageRefresh; closed?: boolean; scope?: string; src?: string; imageKey?: number } = {}) {
  const { refresh, closed, scope, src = '/map.png?t=1', imageKey = 11 } = props;
  return <ExamImageProvider refresh={refresh} closed={closed} scope={scope}><ExamImage src={src} alt="Town map" imageKey={imageKey} /></ExamImageProvider>;
}

it('shows only the picture while nothing is wrong', () => {
  render(draw());
  fireEvent.load(tag()!);
  expect(screen.getByRole('img', { name: 'Town map' })).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('one press draws the tag again with the same address, and asks for nothing when that works', async () => {
  const refresh = vi.fn<ExamImageRefresh>();
  render(draw({ refresh }));
  const first = tag();
  fireEvent.error(first!);
  expect(screen.getByRole('alert').textContent).toBe(FAILED);
  expect(tag()).toBeNull();
  fireEvent.click(button());
  expect(tag()).not.toBe(first);
  expect(tag()!.getAttribute('src')).toBe('/map.png?t=1');
  fireEvent.load(tag()!);
  await settle();
  expect(refresh).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('img', { name: 'Town map' })).toBeTruthy();
});

it('the same press asks once for a fresh address when the old one fails again', async () => {
  const refresh = vi.fn<ExamImageRefresh>(async () => '/map.png?t=2');
  render(draw({ refresh }));
  fireEvent.error(tag()!);
  fireEvent.click(button());
  fireEvent.error(tag()!);
  await settle();
  expect(refresh.mock.calls).toEqual([[11]]);
  expect(tag()!.getAttribute('src')).toBe('/map.png?t=2');
  fireEvent.error(tag()!);
  await settle();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('alert').textContent).toBe(STILL);
});

it('draws a new tag even when the fresh address is the same one', async () => {
  render(draw({ refresh: async () => '/map.png?t=1' }));
  fireEvent.error(tag()!);
  fireEvent.click(button());
  const second = tag();
  fireEvent.error(second!);
  await settle();
  expect(tag()).toBeTruthy();
  expect(tag()).not.toBe(second);
  fireEvent.load(tag()!);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  ['the read fails', async () => { throw new Error('409'); }],
  ['the paper has no address', async () => null],
])('keeps the line and the button when %s', async (_name, refresh) => {
  render(draw({ refresh: refresh as ExamImageRefresh }));
  fireEvent.error(tag()!);
  fireEvent.click(button());
  fireEvent.error(tag()!);
  await settle();
  expect(screen.getByRole('alert').textContent).toBe(STILL);
  expect(button().getAttribute('aria-disabled')).toBeNull();
});

it('does nothing on a second press while the first is running', async () => {
  const reply = deferred<string | null>();
  const refresh = vi.fn<ExamImageRefresh>(() => reply.promise);
  render(draw({ refresh }));
  fireEvent.error(tag()!);
  fireEvent.click(button());
  fireEvent.error(tag()!);
  fireEvent.click(button());
  await settle();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('alert').textContent).toBe('Loading the picture…');
});

it('back online: draws the tag again and never reads the paper', async () => {
  const refresh = vi.fn<ExamImageRefresh>(async () => '/map.png?t=2');
  render(draw({ refresh }));
  fireEvent.error(tag()!);
  fireEvent(window, new Event('online'));
  expect(tag()!.getAttribute('src')).toBe('/map.png?t=1');
  fireEvent.error(tag()!);
  await settle();
  expect(refresh).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toBe(FAILED);
  fireEvent(window, new Event('online'));
  fireEvent.load(tag()!);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  ['submitted', { closed: true }],
  ['another attempt or part', { scope: 'b' }],
  ['another picture', { imageKey: 21, src: '/plan.png' }],
])('drops a late address: %s', async (_name, after) => {
  const reply = deferred<string | null>();
  const refresh: ExamImageRefresh = () => reply.promise;
  const view = render(draw({ refresh, scope: 'a' }));
  fireEvent.error(tag()!);
  fireEvent.click(button());
  fireEvent.error(tag()!);
  view.rerender(draw({ refresh, scope: 'a', ...after }));
  reply.resolve('/late.png');
  await settle();
  expect(document.querySelector('img[src="/late.png"]')).toBeNull();
  if ('src' in after) expect(tag()!.getAttribute('src')).toBe('/plan.png');
  else expect(screen.getByRole('alert').textContent).toBe(STILL);
});

it('the button stops after the submit', () => {
  const view = render(draw());
  fireEvent.error(tag()!);
  view.rerender(draw({ closed: true }));
  expect(button().disabled).toBe(true);
});

it('a new address from the room is tried by itself, with the line kept until it loads', () => {
  const view = render(draw());
  fireEvent.error(tag()!);
  view.rerender(draw({ src: '/map.png?t=9' }));
  expect(tag()!.getAttribute('src')).toBe('/map.png?t=9');
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.load(tag()!);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps the keyboard at the picture once the button goes away', () => {
  render(draw());
  fireEvent.error(tag()!);
  button().focus();
  fireEvent.click(button());
  fireEvent.load(tag()!);
  expect(document.activeElement?.contains(tag())).toBe(true);
  expect(document.activeElement).not.toBe(document.body);
});

it('speaks Vietnamese in practice', async () => {
  render(<ExamImage src="/map.png" alt="Sơ đồ" lang="vi" />);
  fireEvent.error(tag()!);
  expect(screen.getByRole('alert').textContent).toBe('Hình chưa tải được.');
  fireEvent.click(screen.getByRole('button', { name: 'Tải lại hình' }));
  fireEvent.error(tag()!);
  await settle();
  expect(screen.getByRole('alert').textContent).toBe('Hình vẫn chưa tải được. Bạn kiểm tra mạng rồi thử lại.');
});
