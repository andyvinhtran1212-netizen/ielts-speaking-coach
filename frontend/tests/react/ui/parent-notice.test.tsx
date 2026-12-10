import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { ParentNotice } from '@/components/ui/parent-notice';

afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); });

it('shows the sentence of a known key, drops ?notice from the address, and can be closed', () => {
  window.history.replaceState(null, '', '/account/orders?notice=order-missing&page=2');
  render(<ParentNotice />);
  expect(screen.getByText(/Không tìm thấy đơn đăng ký này nên bạn được đưa về Đơn đăng ký/)).toBeTruthy();
  expect(window.location.search).toBe('?page=2');
  fireEvent.click(screen.getByRole('button', { name: 'Đóng' }));
  expect(screen.queryByText(/Không tìm thấy đơn/)).toBeNull();
});

it('prints nothing for an unknown key and leaves the address alone', () => {
  window.history.replaceState(null, '', '/x?notice=%3Cb%3Ehi');
  const { container } = render(<ParentNotice />);
  expect(container.textContent).toBe('');
  expect(window.location.search).toBe('?notice=%3Cb%3Ehi');
});
