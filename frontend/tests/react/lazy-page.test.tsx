// V2-SECOND-LOAD-REST-1 (962): a v2 page is on screen, and sends its first
// request, as soon as its code arrives; React's 300 ms hold on a Suspense
// fallback no longer sits in between.
import { act, cleanup, render, screen } from '@testing-library/react';
import { Activity, StrictMode, useEffect, type ComponentType } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { EarlyTreeBoundary } from '@/components/learner/early-tree-boundary';
import { lazyPage } from '@/components/learner/lazy-page';

const opened = vi.fn();
function Page({ accountId }: { accountId: string }) {
  useEffect(() => { opened(accountId); }, [accountId]);
  return <p>page of {accountId}</p>;
}
type View = ComponentType<{ accountId: string }>;
/** Code that arrives when the test says so. */
function code() {
  const flights: { resolve: (view: View) => void; reject: (error: unknown) => void }[] = [];
  const load = vi.fn(() => new Promise<View>((resolve, reject) => { flights.push({ resolve, reject }); }));
  return { flights, load, Lazy: lazyPage(load) };
}
const inBoundary = (page: React.ReactNode, settled: boolean) => (
  <EarlyTreeBoundary settled={settled} fallback={<p>old page</p>}>{page}</EarlyTreeBoundary>
);

beforeEach(() => { opened.mockClear(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('shows the page the moment its code arrives, with no timer in between', async () => {
  vi.useFakeTimers();
  const { flights, load, Lazy } = code();
  const { container } = render(<Lazy accountId="a" />);
  expect(container.textContent).toBe('');
  await act(async () => { flights[0].resolve(Page); });
  expect(screen.getByText('page of a')).toBeTruthy();
  expect(opened).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
});

it('code already here renders at once for another account, and is not loaded again', async () => {
  const { flights, load, Lazy } = code();
  const first = render(<Lazy key="a" accountId="a" />);
  await act(async () => { flights[0].resolve(Page); });
  first.rerender(<Lazy key="b" accountId="b" />);
  expect(screen.getByText('page of b')).toBeTruthy();
  expect(screen.queryByText('page of a')).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
});

it('code that lands after the account changed opens the page of the account on screen, once', async () => {
  const { flights, Lazy } = code();
  const view = render(<Lazy key="a" accountId="a" />);
  view.rerender(<Lazy key="b" accountId="b" />);
  await act(async () => { flights.forEach((flight) => flight.resolve(Page)); });
  expect(screen.getByText('page of b')).toBeTruthy();
  expect(opened.mock.calls).toEqual([['b']]);
});

it('code that cannot be loaded goes to the boundary: old page while the profile is open, route error once it is on', async () => {
  const early = code();
  render(inBoundary(<early.Lazy accountId="a" />, false));
  await act(async () => { early.flights[0].reject(new Error('ChunkLoadError')); });
  expect(screen.getByText('old page')).toBeTruthy();
  cleanup();

  const settled = code();
  render(inBoundary(<settled.Lazy accountId="a" />, true));
  await expect(act(async () => { settled.flights[0].reject(new Error('ChunkLoadError')); })).rejects.toThrow('ChunkLoadError');
});

it('after a failed load, a new mount tries again', async () => {
  const { flights, load, Lazy } = code();
  render(inBoundary(<Lazy accountId="a" />, false));
  await act(async () => { flights[0].reject(new Error('offline')); });
  cleanup();
  render(<Lazy accountId="a" />);
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => { flights[1].resolve(Page); });
  expect(screen.getByText('page of a')).toBeTruthy();
});

it('survives the double mount of StrictMode', async () => {
  const { flights, Lazy } = code();
  render(<StrictMode><Lazy accountId="a" /></StrictMode>);
  await act(async () => { flights.forEach((flight) => flight.resolve(Page)); });
  expect(screen.getByText('page of a')).toBeTruthy();
});

it('code that lands while the page is kept hidden is on screen when the learner comes back', async () => {
  const { flights, load, Lazy } = code();
  const kept = (mode: 'visible' | 'hidden') => <Activity mode={mode}><Lazy accountId="a" /></Activity>;
  const view = render(kept('visible'));
  view.rerender(kept('hidden'));
  await act(async () => { flights[0].resolve(Page); });
  expect(opened).not.toHaveBeenCalled();
  view.rerender(kept('visible'));
  expect(screen.getByText('page of a')).toBeTruthy();
  expect(opened).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
});

it('code that failed while the page was hidden is asked for again when the learner comes back', async () => {
  const { flights, load, Lazy } = code();
  const kept = (mode: 'visible' | 'hidden') => <Activity mode={mode}><Lazy accountId="a" /></Activity>;
  const view = render(kept('visible'));
  view.rerender(kept('hidden'));
  await act(async () => { flights[0].reject(new Error('offline')); });
  view.rerender(kept('visible'));
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => { flights[1].resolve(Page); });
  expect(screen.getByText('page of a')).toBeTruthy();
});
