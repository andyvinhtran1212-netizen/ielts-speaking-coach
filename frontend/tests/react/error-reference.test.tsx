// PUBLICSITE-0059 FR-015 (G05-T15): the reference code and "Sao chép mã".
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ErrorReference, referenceCode } from '@/app/error-reference';
import RouteError from '@/app/error';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('referenceCode: the API request id wins over the render digest; none → null', () => {
  expect(referenceCode(Object.assign(new Error('x'), { request_id: 'req-1', digest: 'd' }))).toBe('req-1');
  expect(referenceCode(Object.assign(new Error('x'), { digest: 'd-9' }))).toBe('d-9');
  expect(referenceCode(new Error('x'))).toBeNull();
  expect(referenceCode(null)).toBeNull();
});

it('copy: label becomes "Đã sao chép" for 3 seconds and is announced', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  render(<ErrorReference code="abc-123" />);
  await act(async () => { screen.getByRole('button', { name: 'Sao chép mã' }).click(); });
  expect(writeText).toHaveBeenCalledWith('abc-123');
  expect(screen.getByRole('button', { name: 'Đã sao chép' })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toMatch(/Đã sao chép/);
  act(() => { vi.advanceTimersByTime(3001); });
  expect(screen.getByRole('button', { name: 'Sao chép mã' })).toBeTruthy();
});

it('copy: a refused clipboard does not claim success', async () => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('no')) }, configurable: true });
  render(<ErrorReference code="abc-123" />);
  await act(async () => { screen.getByRole('button', { name: 'Sao chép mã' }).click(); });
  expect(screen.queryByRole('button', { name: 'Đã sao chép' })).toBeNull();
});

it('route error screen shows the code and never the message', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = Object.assign(new Error('SECRET stack detail'), { request_id: 'req-77' });
  render(<RouteError error={error} reset={() => {}} />);
  expect(screen.getByText('req-77')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/SECRET/);
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
});
