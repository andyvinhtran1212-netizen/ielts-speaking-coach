// READING-PASSAGE-PLAIN-1: the passage stays readable while the text renderer is missing. Invented text.
import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlainPassage } from '@/components/plain-passage';
import { plainPassageParagraphs } from '@/lib/passage-plain.mjs';
import { usePassageMarkdown } from '@/lib/use-passage-markdown';

const TEXT = '**A** The kiln\nwas cold.\n\n**B** The *old* rent rose.';
const report = vi.fn();
const w = window as any;

function Page({ markdown = TEXT, scopeKey = '1' }) {
  const ref = useRef<HTMLDivElement>(null);
  const html = usePassageMarkdown({ markdown, scopeKey, scopeRef: ref, where: 'test' });
  return <div ref={ref}>{html ? <div data-full="" dangerouslySetInnerHTML={{ __html: html }} /> : <PlainPassage markdown={markdown} />}</div>;
}
const scripts = {
  marked: () => { w.marked = { parse: (t: string) => t }; },
  DOMPurify: () => { w.DOMPurify = { sanitize: (t: string) => t }; },
  // Like public/js/markdown.js: it answers with one <pre> when a library is missing.
  renderMarkdown: () => { w.renderMarkdown = (t: string) => (w.marked && w.DOMPurify ? `<p>full ${t}</p>` : `<pre class="md-fallback">${t}</pre>`); },
};
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const full = () => document.querySelector('[data-full]');
const plain = () => [...document.querySelectorAll('[data-passage-plain] p')].map((p) => p.textContent);

beforeEach(() => { vi.useFakeTimers(); report.mockReset(); w.aver = { reportError: report }; });
afterEach(() => { cleanup(); vi.useRealTimers(); for (const name of ['aver', ...Object.keys(scripts)]) delete w[name]; });

describe('usePassageMarkdown', () => {
  for (const missing of Object.keys(scripts) as (keyof typeof scripts)[]) {
    it(`without ${missing}: separate paragraphs, one report, and the full text within 3 s of its arrival`, async () => {
      for (const name of Object.keys(scripts) as (keyof typeof scripts)[]) if (name !== missing) scripts[name]();
      render(<Page />);
      await wait(25_000);
      expect(full()).toBeNull();
      expect(document.querySelector('pre')).toBeNull();
      expect(plain()).toEqual(['A The kiln\nwas cold.', 'B The old rent rose.']);
      expect(report).toHaveBeenCalledTimes(1);
      scripts[missing]();
      await wait(3_000);
      expect(full()?.textContent).toContain('full');
      expect(plain()).toEqual([]);
      expect(report).toHaveBeenCalledTimes(1);
    });
  }

  it('another passage while the scripts are still missing: no second report, and it too turns full', async () => {
    const view = render(<Page />);
    await wait(12_000);
    view.rerender(<Page markdown="Second one." scopeKey="2" />);
    await wait(15_000);
    expect(plain()).toEqual(['Second one.']);
    expect(report).toHaveBeenCalledTimes(1);
    Object.values(scripts).forEach((load) => load());
    await wait(3_000);
    expect(full()?.textContent).toBe('full Second one.');
  });

  it('stops looking once the page is left', async () => {
    const view = render(<Page />);
    await wait(12_000);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('plainPassageParagraphs', () => {
  it('drops the marks, keeps the words', () => {
    expect(plainPassageParagraphs('## Kilns\r\n\r\n***A*** *One* fire.\n \n\nIt cost 3 * 4 coins.').map((b) => b.text))
      .toEqual(['Kilns', 'A One fire.', 'It cost 3 * 4 coins.']);
  });
  it('keeps the lines of a table and a list', () => {
    expect(plainPassageParagraphs('| Year | Pots |\n|---|---|\n| 1901 | 12 |\n\n* clay\n* ash\n\nplain\ntext'))
      .toEqual([
        { text: '| Year | Pots |\n|---|---|\n| 1901 | 12 |', keepLines: true },
        { text: '• clay\n• ash', keepLines: true },
        { text: 'plain\ntext', keepLines: false },
      ]);
  });
});
