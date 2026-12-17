// PUBLICSITE-0059 FR-017 (G05-T15): the offline strip.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OfflineBanner, useConnection } from '@/components/ui/offline-banner';

function Probe({ mode }: { mode?: 'page' | 'work' | 'exam' }) {
  const { state, reportFailure } = useConnection();
  return (
    <>
      <button onClick={reportFailure}>save failed</button>
      <OfflineBanner state={state} mode={mode} savedAt="2026-12-01T03:05:00Z" />
    </>
  );
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('OfflineBanner', () => {
  it('shows on the offline event, goes green on online for 5 seconds, then hides', () => {
    render(<Probe />);
    expect(screen.queryByRole('status')).toBeNull();
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(screen.getByRole('status').textContent).toMatch(/Bạn đang ngoại tuyến/);
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(screen.getByRole('status').getAttribute('data-connection')).toBe('reconnected');
    act(() => { vi.advanceTimersByTime(4999); });
    expect(screen.getByRole('status')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2); });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('turns on when a save fails because of the network, and names the last save while working', () => {
    render(<Probe mode="work" />);
    act(() => { screen.getByText('save failed').click(); });
    expect(screen.getByRole('status').textContent).toMatch(/Bài của bạn đã lưu tới 10:05/);
  });

  it('exam room: English labels', () => {
    render(<Probe mode="exam" />);
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(screen.getByRole('status').getAttribute('lang')).toBe('en');
    expect(screen.getByRole('status').textContent).toMatch(/^Connection lost/);
  });
});
