// Item 369 (FE-TEST-TIMING-FLAKE-1, D-397): while the auth stack has not
// loaded, AuthProvider polls `window.getSupabase` every 50 ms for up to 10 s.
// Unmounting must stop that poll: before this fix the poll kept running after
// teardown and, once the test environment was gone, threw
// "ReferenceError: window is not defined" (auth-provider.tsx:85, CI on staging).
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AuthProvider, useAuth } from '@/lib/auth/auth-provider';

function Status() {
  const { status } = useAuth();
  return <span>{status}</span>;
}

beforeEach(() => {
  vi.useFakeTimers();
  Reflect.deleteProperty(window, 'getSupabase');
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'getSupabase');
  vi.useRealTimers();
});

it('unmounting while the auth stack is still loading leaves no poll running and applies no session', async () => {
  const view = render(<AuthProvider><Status /></AuthProvider>);
  expect(screen.getByText('initial-loading')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(120); });
  expect(vi.getTimerCount()).toBeGreaterThan(0); // the 50 ms poll is pending

  view.unmount();
  expect(vi.getTimerCount()).toBe(0);

  // The stack arriving after teardown is never read and no session is applied.
  const getSupabase = vi.fn(() => ({ auth: { getSession: vi.fn(), onAuthStateChange: vi.fn() } }));
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: getSupabase });
  await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
  expect(getSupabase).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('still polls until the stack arrives and then reads the session (behaviour unchanged)', async () => {
  render(<AuthProvider><Status /></AuthProvider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(screen.getByText('initial-loading')).toBeTruthy();
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: {
      getSession: async () => ({ data: { session: null } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    } }),
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(screen.getByText('signed-out')).toBeTruthy();
});

it('still fails closed to signed-out after 10 s without the stack (behaviour unchanged)', async () => {
  render(<AuthProvider><Status /></AuthProvider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(9_900); });
  expect(screen.getByText('initial-loading')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(screen.getByText('signed-out')).toBeTruthy();
});
