// HOME-PREHYDRATE-SR-STATUS-1 (D-403): while <html data-lv2-hint="on"> hides the
// legacy tree and body::before draws "Đang mở Hôm nay", a screen reader must get
// the same words as a status; without the attribute the element is out of the
// accessibility tree. The real home.css is applied through a <style> tag (jsdom
// does not load <link> stylesheets), so the visibility comes from its rules.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';

import { PREHYDRATE_STATUS_TEXT, PrehydrateStatus } from '@/app/(authed-home)/prehydrate-status';
import { LV2_PREHYDRATE_ATTR } from '@/lib/auth/learner-v2-prehydrate-script.mjs';

let style: HTMLStyleElement;

beforeAll(() => {
  style = document.createElement('style');
  style.textContent = readFileSync(resolve(__dirname, '../../public/css/home.css'), 'utf8');
  document.head.appendChild(style);
});

afterAll(() => style.remove());

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute(LV2_PREHYDRATE_ATTR);
});

it('exposes the waiting frame as a status only while the hint attribute is on', () => {
  document.documentElement.setAttribute(LV2_PREHYDRATE_ATTR, 'on');
  render(<PrehydrateStatus />);
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Đang mở Hôm nay');
  expect(PREHYDRATE_STATUS_TEXT).toBe('Đang mở Hôm nay');
  const computed = getComputedStyle(status);
  expect(computed.display).toBe('block');
  expect(computed.position).toBe('fixed');
  expect(computed.width).toBe('1px');
  expect(computed.overflow).toBe('hidden');
});

it('is out of the accessibility tree without the attribute', () => {
  render(<PrehydrateStatus />);
  expect(screen.queryByRole('status')).toBeNull();
  expect(getComputedStyle(screen.getByText('Đang mở Hôm nay', { ignore: false })).display).toBe('none');
});

it('drops out of the accessibility tree when the attribute is removed, without unmounting', () => {
  document.documentElement.setAttribute(LV2_PREHYDRATE_ATTR, 'on');
  render(<PrehydrateStatus />);
  const status = screen.getByRole('status');
  document.documentElement.removeAttribute(LV2_PREHYDRATE_ATTR);
  expect(status.isConnected).toBe(true);
  expect(screen.queryByRole('status')).toBeNull();
});

it('leaves other values of the attribute alone', () => {
  document.documentElement.setAttribute(LV2_PREHYDRATE_ATTR, 'off');
  render(<PrehydrateStatus />);
  expect(screen.queryByRole('status')).toBeNull();
});
