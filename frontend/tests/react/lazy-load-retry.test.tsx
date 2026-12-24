import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RouteError from '@/app/error';
import GlobalError from '@/app/global-error';
import { isChunkLoadError } from '@/lib/chunk-load-error';

const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value });
}

function makeChunkError(message = 'Loading chunk 123 failed.'): Error {
  const err = new Error(message);
  err.name = 'ChunkLoadError';
  return err;
}

describe('isChunkLoadError', () => {
  it('matches ChunkLoadError name and "Failed to load chunk" prefix only', () => {
    expect(isChunkLoadError(makeChunkError())).toBe(true);
    expect(isChunkLoadError(new Error('Failed to load chunk /_next/static/chunks/room.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Failed to fetch'))).toBe(false);
    expect(isChunkLoadError(new Error('Something failed while loading chunk'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError('ChunkLoadError')).toBe(false);
  });
});

describe('LAZY-LOAD-RETRY-1 error boundaries', () => {
  const reload = vi.fn();

  beforeEach(() => {
    reload.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('location', { ...window.location, reload });
    setOnline(true);
  });

  afterEach(() => {
    cleanup();
    document.querySelectorAll('iframe').forEach((frame) => frame.remove());
    vi.unstubAllGlobals();
    if (originalOnLine) {
      Object.defineProperty(Navigator.prototype, 'onLine', originalOnLine);
    } else {
      delete (window.navigator as { onLine?: boolean }).onLine;
    }
    vi.restoreAllMocks();
  });

  it('RouteError shows chunk copy and reloads on click while keeping recovery links and reference', () => {
    const error = Object.assign(makeChunkError(), { digest: 'chunk-ref-1' });
    const reset = vi.fn();
    render(<RouteError error={error} reset={reset} />);

    expect(screen.getByRole('heading', { name: 'Chưa tải được trang này' })).toBeTruthy();
    expect(
      screen.getByText(
        'Mạng bị ngắt, hoặc trang vừa được cập nhật. Kiểm tra mạng rồi tải lại trang. Phần đã lưu vẫn còn; phần chưa lưu có thể phải làm lại.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('chunk-ref-1').tagName).toBe('CODE');
    expect(screen.getByRole('link', { name: 'Về trang chủ' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Báo lỗi này' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Tải lại trang' }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });

  it('RouteError handles "Failed to load chunk" message prefix as a chunk error', () => {
    const error = new Error('Failed to load chunk /_next/static/chunks/reading.js');
    const reset = vi.fn();
    render(<RouteError error={error} reset={reset} />);

    fireEvent.click(screen.getByRole('button', { name: 'Tải lại trang' }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });

  it('RouteError offline: first click shows status notice without reloading, second click reloads', () => {
    setOnline(false);
    const reset = vi.fn();
    render(<RouteError error={makeChunkError()} reset={reset} />);

    const button = screen.getByRole('button', { name: 'Tải lại trang' });
    fireEvent.click(button);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe(
      'Máy đang mất mạng. Có mạng lại rồi bấm Tải lại trang.',
    );

    fireEvent.click(button);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });

  it('RouteError offline notice clears automatically on the browser online event', () => {
    setOnline(false);
    render(<RouteError error={makeChunkError()} reset={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Tải lại trang' }));
    expect(screen.getByRole('status')).toBeTruthy();

    act(() => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('RouteError keeps original screen and calls reset() for "Failed to fetch"', () => {
    const reset = vi.fn();
    render(<RouteError error={new TypeError('Failed to fetch')} reset={reset} />);

    expect(screen.getByRole('heading', { name: 'Trang này vừa gặp sự cố' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('GlobalError reloads on ChunkLoadError while keeping existing copy, and calls reset() for "Failed to fetch"', () => {
    const resetChunk = vi.fn();
    const frame1 = document.body.appendChild(document.createElement('iframe'));
    const view1 = render(<GlobalError error={makeChunkError()} reset={resetChunk} />, {
      container: frame1.contentDocument!,
    });
    expect(view1.getByRole('heading', { name: 'Không thể mở ứng dụng' })).toBeTruthy();
    fireEvent.click(view1.getByRole('button', { name: 'Tải lại ứng dụng' }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(resetChunk).not.toHaveBeenCalled();

    cleanup();
    reload.mockReset();

    const resetFetch = vi.fn();
    const frame2 = document.body.appendChild(document.createElement('iframe'));
    const view2 = render(<GlobalError error={new TypeError('Failed to fetch')} reset={resetFetch} />, {
      container: frame2.contentDocument!,
    });
    fireEvent.click(view2.getByRole('button', { name: 'Tải lại ứng dụng' }));
    expect(resetFetch).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });
});
