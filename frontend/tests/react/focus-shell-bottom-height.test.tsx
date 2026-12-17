import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FocusShell } from '@/components/ui/shell/focus-shell';

// EXAMROOM-0066 H115: the sticky bottom strip hides what scrolls under it, so
// the shell publishes its height for `scroll-padding-bottom` on <html>.
const VAR = '--av2-focus-bottom-h';
let height = 97;
let fire: (() => void) | null = null;
let disconnected = 0;

beforeEach(() => {
  height = 97;
  fire = null;
  disconnected = 0;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) { fire = cb; }
      observe() {}
      disconnect() { disconnected += 1; }
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty(VAR);
});

const read = () => document.documentElement.style.getPropertyValue(VAR);
const shell = (props: object = {}) => (
  <FocusShell mode="exam" title="T" exitHref="/x" hasUnsavedWork={() => false} bottom={<div>strip</div>} {...props}>
    body
  </FocusShell>
);

it('publishes the strip height, follows resizes and clears on unmount', () => {
  const { unmount } = render(shell());
  expect(read()).toBe('97px');
  height = 140;
  act(() => fire?.());
  expect(read()).toBe('140px');
  unmount();
  expect(read()).toBe('');
  expect(disconnected).toBe(1);
});

it('publishes nothing without a bottom strip', () => {
  render(shell({ bottom: undefined }));
  expect(read()).toBe('');
});
