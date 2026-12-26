// @vitest-environment node
// Mục 1110: the home page lists only the Library shelves that have articles.
import { Writable } from 'node:stream';
import type { ReactNode } from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const getLibrarySummary = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('next/server', () => ({ connection: async () => {} }));
vi.mock('@/lib/commerce-api', () => ({ getCatalog: vi.fn(async () => ({ items: [] })) }));
vi.mock('@/lib/home-data', () => ({ getLibrarySummary }));
vi.mock('@/lib/site-info', () => ({ getSiteInfo: vi.fn(async () => ({ enroll: { confirm_sla: '' } })) }));
vi.mock('@/app/(marketing)/home-sample', () => ({ getHomeSample: vi.fn(async () => null) }));
vi.mock('@/app/(marketing)/home-frame', () => ({
  HomeFrame: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useHomeSignedIn: () => false,
}));

import HomePage from '@/app/(marketing)/page';

/** The page once every read has answered. */
function settledHtml(): Promise<string> {
  return new Promise((resolve, reject) => {
    let html = '';
    const sink = new Writable({ write(chunk, _encoding, done) { html += chunk; done(); } });
    sink.on('finish', () => resolve(html));
    const stream = renderToPipeableStream(<HomePage />, {
      onAllReady: () => stream.pipe(sink),
      onError: reject,
      progressiveChunkSize: Infinity, // print each block in place, not as a later patch
    });
  });
}

const SHELF = /href="([^"]+)"[^>]*><span[^>]*>[^<]+<\/span><span[^>]*>[^<]+<\/span>(?:<span[^>]*>([^<]+)<\/span>)?<span[^>]*>Vào kệ/g;
const shelves = (html: string) => [...html.matchAll(SHELF)].map((m) => [m[1], m[2] ?? null]);

const SHIPPED = { grammar: { total: 138 }, vocabulary: { total: 811 } };
const EMPTY = { writing_samples: { total: 0 }, writing_guides: { total: 0 }, speaking: { total: 0, with_video: 0 } };

beforeEach(() => { getLibrarySummary.mockReset(); });

it('leaves out the shelves with no article, there and in the FAQ', async () => {
  getLibrarySummary.mockResolvedValue({ ...EMPTY, ...SHIPPED });
  const html = await settledHtml();
  expect(shelves(html)).toEqual([['/grammar', '138 bài'], ['/vocabulary', '811 mục từ']]);
  expect(html).not.toContain('Chưa có đề nào');
  expect(html).toContain('không cần tài khoản: ngữ pháp và từ vựng.');
});

it('brings a shelf back with its first article', async () => {
  getLibrarySummary.mockResolvedValue({ ...EMPTY, ...SHIPPED, writing_guides: { total: 1 } });
  expect(shelves(await settledHtml()).map(([href]) => href)).toEqual(['/library/writing-guides', '/grammar', '/vocabulary']);
});

it('keeps every shelf, without numbers, when the counts cannot be read', async () => {
  getLibrarySummary.mockResolvedValue(null);
  expect(shelves(await settledHtml())).toEqual([
    ['/library/writing-samples', null], ['/library/writing-guides', null], ['/library/speaking', null], ['/grammar', null], ['/vocabulary', null],
  ]);
});

it('says so in one line when every shelf is empty', async () => {
  getLibrarySummary.mockResolvedValue({ ...EMPTY, grammar: { total: 0 }, vocabulary: { total: 0 } });
  const html = await settledHtml();
  expect(shelves(html)).toEqual([]);
  expect(html).toContain('Thư viện chưa có bài nào.');
});

it('shows only the shelves that are never empty while the counts load', () => {
  getLibrarySummary.mockReturnValue(new Promise(() => {}));
  expect(shelves(renderToStaticMarkup(<HomePage />)).map(([href]) => href)).toEqual(['/grammar', '/vocabulary']);
});
