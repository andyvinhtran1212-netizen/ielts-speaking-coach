// Mục 455 (WHEN-GLOBAL-READY-TEARDOWN-1): the passage polls for
// `window.renderMarkdown` every 50 ms for up to 10 s. Unmounting must stop that
// poll: it used to outlive the test environment and throw
// "ReferenceError: window is not defined" (practice-reading-text.tsx:74, CI).
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PracticeReadingText } from '@/app/(authed-reading)/reading/practice-reading-text';

const glossary: { term: string }[] = [];
const noop = () => {};
const passage = () => <PracticeReadingText body="Paragraph one." glossary={glossary} support={null} translation={null}
  evidenceSelection={null} onGlossary={noop} onZoom={noop} onReturn={noop} />;

beforeEach(() => {
  vi.useFakeTimers();
  Reflect.deleteProperty(window, 'renderMarkdown');
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'renderMarkdown');
  vi.useRealTimers();
});

it('unmounting while Markdown is still loading leaves no poll running and reports nothing', async () => {
  const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
  const view = render(passage());
  await act(async () => { await vi.advanceTimersByTimeAsync(120); });
  expect(vi.getTimerCount()).toBeGreaterThan(0); // the 50 ms poll is pending

  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(reported).not.toHaveBeenCalled();
});

it('still renders the passage once Markdown arrives (behaviour unchanged)', async () => {
  const { container } = render(passage());
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(container.querySelector('strong')).toBeNull();
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: () => '<p><strong>Rendered</strong></p>' });
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(container.querySelector('strong')?.textContent).toBe('Rendered');
});
