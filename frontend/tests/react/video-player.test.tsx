// COURSELESSON-0064 plan 5.7: the lesson video player. A message is believed only from
// our iframe on the no-cookie origin; `available:false` never builds a `<video>` or a
// `src`; the page says "listening" after the iframe loads.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { VideoPlayer } from '@/components/ui/video-player';

const ORIGIN = 'https://www.youtube-nocookie.com';
const info = (time: number, state: number) => JSON.stringify({ event: 'infoDelivery', info: { currentTime: time, playerState: state } });

function post(source: unknown, origin: string, data: string) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { source: source as MessageEventSource, origin, data }));
  });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

function mount(over: Partial<React.ComponentProps<typeof VideoPlayer>> = {}) {
  const onSave = vi.fn(async () => undefined);
  const view = render(
    <VideoPlayer title="Bài 2" source="youtube" videoRef="dQw4w9WgXcQ" available seconds={600} startAt={125} onSave={onSave} {...over} />,
  );
  const frame = view.container.querySelector('iframe') as HTMLIFrameElement;
  return { onSave, view, frame };
}

it('embeds the no-cookie URL with enablejsapi, the page origin and the resume start; never autoplay', () => {
  const { frame } = mount();
  const url = new URL(frame.src);
  expect(url.origin).toBe(ORIGIN);
  expect(url.pathname).toBe('/embed/dQw4w9WgXcQ');
  expect(url.searchParams.get('enablejsapi')).toBe('1');
  expect(url.searchParams.get('origin')).toBe(window.location.origin);
  expect(url.searchParams.get('start')).toBe('125');
  expect(url.searchParams.has('autoplay')).toBe(false);
  expect(document.querySelector('script[src*="iframe_api"]')).toBeNull();
});

it('tells the iframe it is listening once, after load, only to the no-cookie origin', () => {
  const { frame } = mount();
  const post_ = vi.fn();
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: { postMessage: post_ } });
  fireEvent.load(frame);
  expect(post_).toHaveBeenCalledTimes(1);
  expect(post_).toHaveBeenCalledWith(JSON.stringify({ event: 'listening' }), ORIGIN);
});

it('ignores a message from the wrong origin or the wrong source', async () => {
  const { onSave, frame } = mount();
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window });
  post(window, 'https://evil.example', info(300, 1));
  post({}, ORIGIN, info(300, 1));
  post(window, ORIGIN, 'not json');
  expect(onSave).not.toHaveBeenCalled();
});

it('saves the position of a genuine report, again on pause, and with keepalive when the page is left', async () => {
  const { onSave, frame, view } = mount();
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window });
  post(window, ORIGIN, info(130, 1));
  await act(async () => { await Promise.resolve(); });
  expect(onSave).toHaveBeenLastCalledWith(130, { keepalive: false });
  post(window, ORIGIN, info(140, 2));
  await act(async () => { await Promise.resolve(); });
  expect(onSave).toHaveBeenLastCalledWith(140, { keepalive: false });
  post(window, ORIGIN, info(150, 1));
  await act(async () => { await Promise.resolve(); });
  window.dispatchEvent(new Event('pagehide'));
  await act(async () => { await Promise.resolve(); });
  expect(onSave).toHaveBeenLastCalledWith(150, { keepalive: true });
  view.unmount();
});

it('available:false shows "Video chưa sẵn sàng" with no video element, no src and no iframe', () => {
  const { view } = mount({ available: false, videoRef: null, source: 'private_host', unavailableAction: <button type="button">Đánh dấu đã đọc</button> });
  expect(screen.getByText('Video chưa sẵn sàng')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Đánh dấu đã đọc' })).toBeTruthy();
  expect(view.container.querySelector('video')).toBeNull();
  expect(view.container.querySelector('iframe')).toBeNull();
  expect(view.container.querySelector('[src]')).toBeNull();
});

it('a ref that is not an 11-character id never reaches an iframe', () => {
  const { view } = mount({ videoRef: 'abc?autoplay=1' });
  expect(view.container.querySelector('iframe')).toBeNull();
  expect(screen.getByText('Video chưa sẵn sàng')).toBeTruthy();
});

it('a position that failed while saving was not ready is sent when saveReady turns true, with no new player event', async () => {
  let ready = false;
  const onSave = vi.fn(async () => { if (!ready) throw new Error('page session not opened yet'); });
  const { frame, view } = mount({ onSave, saveReady: false });
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window });
  post(window, ORIGIN, info(130, 1));
  post(window, ORIGIN, info(140, 2));                      // paused at 140
  await act(async () => { await Promise.resolve(); });
  const failed = onSave.mock.calls.length;
  expect(failed).toBeGreaterThan(0);
  ready = true;
  view.rerender(
    <VideoPlayer title="Bài 2" source="youtube" videoRef="dQw4w9WgXcQ" available seconds={600} startAt={125} onSave={onSave} saveReady />,
  );
  await act(async () => { await Promise.resolve(); });
  expect(onSave.mock.calls.length).toBe(failed + 1);
  expect(onSave).toHaveBeenLastCalledWith(140, { keepalive: false });
});
