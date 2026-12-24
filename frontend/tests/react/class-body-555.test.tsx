// CLASS-BODY-PHONE-OVERFLOW-1 (item 555, D-649): the session text on "Buổi học"
// is drawn by the real public/js/markdown.js with the real marked and
// DOMPurify; each table gets a scrolling, named frame after sanitising.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ClassSessionsV2 } from '@/app/(authed-my-class)/course/class/class-sessions-v2';

const router = vi.hoisted(() => ({ push: () => {} }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const w = window as unknown as Record<string, unknown>;
const load = (path: string) => {
  // The libraries come from the packages `vendor-runtime.mjs` copies: public/vendor exists only after a build.
  // As classic page scripts: `this` is window, and no module system is in sight.
  new Function('module', 'exports', 'define', readFileSync(resolve(process.cwd(), path), 'utf8'))
    .call(window, undefined, undefined, undefined);
};

async function open(body: string) {
  const klass = { id: 'c1', name: 'Lớp tối', description: null, course: null, instructor: null, weekly_schedule: [] };
  const get = vi.fn(async (path: string) => (path === '/api/class/me' ? {
    has_class: true, class: klass, classes: [klass], class_count: 1, assignments: [],
    lessons: [{ id: 'L1', cohort_id: 'c1', cohort_name: 'Lớp tối', title: 'Chủ đề', lesson_no: 1,
      lesson_date: '2026-11-16', body_md: body, attachments: [], created_at: 'x' }],
    progress: { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null },
    student: { full_name: 'A', student_code: 'S1' },
  } : { has_class: true, items: [], repractice: [], homework_stale: false, degraded: [] }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get } });
  render(<ClassSessionsV2 accountId="learner-1" />);
  return screen.findByRole('article');
}
const TABLE = '| Từ | Nghĩa |\n|---|:-:|\n| tide | thuỷ triều |\n';

beforeEach(() => {
  window.history.replaceState(null, '', '/course/class');
  load('node_modules/marked/marked.min.js');
  load('node_modules/dompurify/dist/purify.min.js');
  load('public/js/markdown.js');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const key of ['marked', 'DOMPurify', 'renderMarkdown']) delete w[key];
});

it('each table sits alone in its own numbered region that Tab reaches', async () => {
  const article = await open(`Mở đầu\n\n${TABLE}\nGiữa\n\n${TABLE}`);
  const first = await screen.findByRole('region', { name: 'Bảng 1, cuộn ngang để xem hết' });
  const second = screen.getByRole('region', { name: 'Bảng 2, cuộn ngang để xem hết' });
  expect(article.querySelectorAll('table')).toHaveLength(2);
  for (const frame of [first, second]) {
    expect(frame.tabIndex).toBe(0);
    expect([...frame.children].map((el) => el.tagName)).toEqual(['TABLE']);
    expect([...frame.querySelectorAll('td')].map((td) => [td.textContent, td.getAttribute('align')]))
      .toEqual([['tide', null], ['thuỷ triều', 'center']]);
  }
});

it('a table inside a table cell gets no frame of its own', async () => {
  await open('<table><tr><td>ngoài<table><tr><td>trong</td></tr></table></td></tr></table>');
  await screen.findByRole('region', { name: 'Bảng 1, cuộn ngang để xem hết' });
  expect(screen.queryByRole('region', { name: /Bảng 2/ })).toBeNull();
});

it('hostile content is still removed, in a table and outside it', async () => {
  const article = await open([
    '<img src="x" onerror="window.pwned=1"><script>window.pwned=1</script><iframe src="https://evil.example"></iframe>',
    '', '[bấm](javascript:alert(1))', '',
    '| <b onclick="window.pwned=1">a</b> | <img src=x onerror=window.pwned=1> |', '|---|---|',
    '| <svg onload=window.pwned=1></svg> | [b](javascript:alert(1)) |', '',
  ].join('\n'));
  await screen.findByRole('region', { name: /Bảng 1/ });
  expect(article.querySelector('script, iframe, svg')).toBeNull();
  // Attributes, not text: an escaped tag shown as words is harmless.
  const attributes = [...article.querySelectorAll('*')].flatMap((el) => [...el.attributes]);
  expect(attributes.filter((a) => /^on/i.test(a.name) || /javascript:/i.test(a.value))).toEqual([]);
});

it('without the Markdown library the whole text is still there, as text', async () => {
  delete w.marked;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const article = await open(`# Tiêu đề\n\n<b>đậm</b>\n\n${TABLE}`);
  await waitFor(() => expect(article.querySelector('pre')).toBeTruthy());
  expect(article.querySelector('pre')!.textContent).toBe(`# Tiêu đề\n\n<b>đậm</b>\n\n${TABLE}`);
  expect(article.querySelector('pre b, table')).toBeNull();
});
