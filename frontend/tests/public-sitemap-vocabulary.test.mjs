import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { buildPublicSitemap, xmlEscapeUrl } from '../lib/public-sitemap-model.mjs';
import { entryHref } from '../lib/vocabulary-suggest.mjs';

const require = createRequire(import.meta.url);
const { resolveSitemap } = require('next/dist/build/webpack/loaders/metadata/resolve-route-data.js');

const ORIGIN = 'https://www.averlearning.com';

test('vocabulary: null and unreadable values leave sitemap identical to baseline', () => {
  const baseline = buildPublicSitemap(null);
  assert.deepEqual(buildPublicSitemap(null, { vocabulary: null }), baseline);
  assert.deepEqual(buildPublicSitemap(null, { vocabulary: { detail: 'unavailable' } }), baseline);
});

test('adds 2 categories x 2 entries using canonical entryHref, skips missing slugs, deduplicates, and omits lastModified', () => {
  const home = {
    categories: [
      { slug: 'tenses', articles: [{ slug: 'present-simple', last_updated: '2026-11-20' }] },
    ],
  };
  const vocabulary = [
    {
      slug: 'env & nature',
      title: 'Environment',
      articles: [
        { category: 'env & nature', slug: 'carbon footprint', headword: 'carbon footprint' },
        { category: 'env & nature', slug: 'green_energy', headword: 'green energy' },
        { category: 'env & nature', slug: '', headword: 'missing slug' },
        { category: 'env & nature', slug: 'green_energy', headword: 'duplicate slug' },
      ],
    },
    {
      slug: 'education',
      title: 'Education',
      articles: [
        { category: 'education', slug: 'curriculum', headword: 'curriculum' },
        { category: 'education', slug: 'lifelong-learning', headword: 'lifelong learning' },
      ],
    },
  ];

  const entries = buildPublicSitemap(home, { vocabulary });
  const vocabEntries = entries.filter((entry) => entry.url.includes('/vocabulary?'));
  assert.equal(vocabEntries.length, 4);

  const expectedWords = [
    { category: 'env & nature', slug: 'carbon footprint' },
    { category: 'env & nature', slug: 'green_energy' },
    { category: 'education', slug: 'curriculum' },
    { category: 'education', slug: 'lifelong-learning' },
  ];
  assert.deepEqual(
    vocabEntries.map((e) => e.url),
    expectedWords.map((w) => xmlEscapeUrl(new URL(entryHref(w), ORIGIN).toString())),
  );
  for (const entry of vocabEntries) {
    assert.ok(entry.url.includes('&amp;slug='), entry.url);
    assert.equal(entry.changeFrequency, 'monthly');
    assert.equal(entry.priority, 0.5);
    assert.equal('lastModified' in entry, false);
  }
  const grammarEntry = entries.find((e) => e.url.includes('/grammar/tenses/present-simple'));
  assert.equal(grammarEntry?.url, `${ORIGIN}/grammar/tenses/present-simple`);
});

test('Next resolveSitemap output has escaped &amp; without double-escaping (&amp;amp;) and zero raw & in <loc>', () => {
  const entries = buildPublicSitemap(null, {
    vocabulary: [
      {
        slug: 'health',
        title: 'Health',
        articles: [
          { category: 'health', slug: 'balanced-diet', headword: 'balanced diet' },
          { category: 'health', slug: 'sleep hygiene', headword: 'sleep hygiene' },
        ],
      },
    ],
  });
  const xml = resolveSitemap(entries);
  assert.ok(xml.includes('<loc>https://www.averlearning.com/vocabulary?cat=health&amp;slug=balanced-diet</loc>'));
  assert.ok(xml.includes('<loc>https://www.averlearning.com/vocabulary?cat=health&amp;slug=sleep%20hygiene</loc>'));
  // Regression guard: if a future Next.js upgrade escapes `<loc>` natively, `&amp;amp;` appears -> remove xmlEscapeUrl.
  assert.equal(xml.includes('&amp;amp;'), false);
  const locs = [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/g)].map((m) => m[1]);
  assert.ok(locs.length >= 6);
  for (const loc of locs) {
    assert.equal(loc.replace(/&(?:amp|lt|gt|quot|apos);/g, '').includes('&'), false, `raw & in <loc>: ${loc}`);
  }
});
