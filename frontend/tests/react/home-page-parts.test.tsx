// PUBLICSITE-0059 G05-T03 — the client parts of the public home page.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { HomeBandPicker } from '@/app/(marketing)/home-band-picker';
import { HomeFaq } from '@/app/(marketing)/home-faq';
import { homeFaqs } from '@/lib/home-content.mjs';

afterEach(cleanup);

const FAQ = [
  { q: 'Câu một?', a: 'Đáp một.' },
  { q: 'Câu hai?', a: 'Đáp hai.' },
  { q: 'Câu ba?', a: 'Đáp ba.' },
];

it('FAQ: first question open, every answer in the DOM, several open at once', () => {
  render(<HomeFaq items={FAQ} />);
  const buttons = screen.getAllByRole('button');
  expect(buttons.map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'false', 'false']);
  // Closed answers stay in the markup (hidden) so a search engine reads them.
  for (const { a } of FAQ) expect(document.body.textContent).toContain(a);
  expect(screen.getByText('Đáp một.').hidden).toBe(false);
  expect(screen.getByText('Đáp hai.').hidden).toBe(true);

  fireEvent.click(buttons[1]);
  expect(buttons.map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'false']);
  fireEvent.click(buttons[0]);
  expect(buttons.map((b) => b.getAttribute('aria-expanded'))).toEqual(['false', 'true', 'false']);
  expect(screen.getByText('Đáp một.').hidden).toBe(true);
});

it('FAQ: each button controls its own answer', () => {
  render(<HomeFaq items={FAQ} />);
  for (const button of screen.getAllByRole('button')) {
    const panel = document.getElementById(button.getAttribute('aria-controls') ?? '');
    expect(panel).not.toBeNull();
  }
});

const BANDS = [
  { band: '7.5', text: 'Essay seven five.', title: 'Từ 7.0 lên 7.5', notes: ['Ghi chú a'] },
  { band: '7.0', text: 'Essay seven.', title: 'Từ 6.0 lên 7.0', notes: [] },
  { band: '6.0', text: 'Essay six.', title: 'Từ 6.0 lên 7.0', notes: ['Ghi chú b'] },
];

it('band picker: aria-pressed buttons switch the visible essay and the notes', () => {
  render(<HomeBandPicker prompt="Prompt?" bands={BANDS} detailHref="/library/writing-samples/x" />);
  const pressed = () => screen.getAllByRole('button').map((b) => b.getAttribute('aria-pressed'));
  expect(pressed()).toEqual(['true', 'false', 'false']);
  expect(screen.getByText('Essay seven five.').hidden).toBe(false);
  expect(screen.getByText('Essay six.').hidden).toBe(true);
  expect(screen.getByText('Ghi chú a')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Band 6.0' }));
  expect(pressed()).toEqual(['false', 'false', 'true']);
  expect(screen.getByText('Essay six.').hidden).toBe(false);
  expect(screen.getByText('Ghi chú b')).toBeTruthy();
  expect(screen.queryByText('Ghi chú a')).toBeNull();
  expect(screen.getByRole('link', { name: 'Đọc cả bài trong Thư viện' }).getAttribute('href')).toBe('/library/writing-samples/x');
});

it('band picker: no link when the sample page is not live', () => {
  render(<HomeBandPicker prompt={null} bands={BANDS} detailHref={null} />);
  expect(screen.queryByRole('link')).toBeNull();
});

it('FAQ: omits Writing 7.5 sample claim when writingSamples total is 0 (HOME-FAQ-SAMPLE-TRUTH-1)', () => {
  render(<HomeFaq items={homeFaqs({ commerce: false, writingSamples: 0, speakingTotal: null })} />);
  expect(document.body.textContent).not.toContain('7.5');
  expect(document.body.textContent).not.toContain('bài mẫu Writing');
  expect(document.body.textContent).toContain('kiến thức Writing');
  expect(document.body.textContent).toContain('ngữ pháp và từ vựng');
});
