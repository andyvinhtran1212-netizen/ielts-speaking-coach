import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it } from 'vitest';

beforeAll(async () => {
  // @ts-expect-error classic browser script, no types
  await import('../../public/js/image-lightbox.js');
});

afterEach(() => (window as any).AvImageLightbox.close());

function openFromButton() {
  const opener = document.createElement('button');
  document.body.appendChild(opener);
  opener.focus();
  (window as any).AvImageLightbox.open('/chart.png', 'Hình đề');
  return opener;
}

it('moves focus to the close button and keeps Tab inside the dialog', () => {
  openFromButton();
  const close = screen.getByRole('button', { name: 'Đóng' });
  expect(document.activeElement).toBe(close);
  expect(fireEvent.keyDown(close, { key: 'Tab' })).toBe(false);
  expect(document.activeElement).toBe(close);
});

it.each([
  ['Escape', () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' })],
  ['the close button', () => fireEvent.click(screen.getByRole('button', { name: 'Đóng' }))],
])('returns focus to the opener after %s', (_name, dismiss) => {
  const opener = openFromButton();
  dismiss();
  expect(document.querySelector('.av-lightbox')!.classList.contains('hidden')).toBe(true);
  expect(document.activeElement).toBe(opener);
});

it('leaves Tab alone once the dialog is closed', () => {
  const opener = openFromButton();
  (window as any).AvImageLightbox.close();
  expect(fireEvent.keyDown(opener, { key: 'Tab' })).toBe(true);
});
