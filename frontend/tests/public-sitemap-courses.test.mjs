import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildPublicSitemap } from '../lib/public-sitemap-model.mjs';

const paths = (entries) => entries.map(({ url }) => new URL(url).pathname);
const COURSES = [{ slug: 'ielts-7' }, { slug: 'speaking-sprint', status: 'coming_soon' }];
const LEGAL = ['/terms', '/privacy', '/contact', '/about'];

test('default options list no /courses* and no legal pages', () => {
  const list = paths(buildPublicSitemap(null, { courses: COURSES }));
  assert.ok(!list.some((p) => p.startsWith('/courses')));
  for (const p of LEGAL) assert.ok(!list.includes(p), p);
});

test('commerce flag on adds /courses and one URL per catalogue course', () => {
  const entries = buildPublicSitemap(null, { commerce: true, courses: COURSES });
  const list = paths(entries);
  assert.ok(list.includes('/courses'));
  assert.ok(list.includes('/courses/ielts-7'));
  assert.ok(list.includes('/courses/speaking-sprint'));
  for (const { url } of entries) assert.ok(url.startsWith('https://www.averlearning.com/'), url);
});

test('commerce flag off ignores the catalogue even when it was read', () => {
  const list = paths(buildPublicSitemap(null, { commerce: false, courses: COURSES }));
  assert.ok(!list.some((p) => p.startsWith('/courses')));
});

test('an unreadable catalogue keeps /courses and drops course URLs; bad slugs and duplicates are skipped', () => {
  assert.deepEqual(
    paths(buildPublicSitemap(null, { commerce: true, courses: null })).filter((p) => p.startsWith('/courses')),
    ['/courses'],
  );
  const list = paths(buildPublicSitemap(null, {
    commerce: true,
    courses: [{ slug: 'a/b' }, { slug: '' }, {}, null, { slug: 'x' }, { slug: 'x' }, { slug: 'a b' }],
  })).filter((p) => p.startsWith('/courses/'));
  assert.deepEqual(list, ['/courses/x', '/courses/a%20b']);
});

test('legal pages are listed only when indexable', () => {
  const on = paths(buildPublicSitemap(null, { legalIndexable: true }));
  for (const p of LEGAL) assert.ok(on.includes(p), p);
  const off = paths(buildPublicSitemap(null, { legalIndexable: false }));
  for (const p of LEGAL) assert.ok(!off.includes(p), p);
});
