import { createRequire } from 'node:module';
import { afterEach, describe, expect, test, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { resolveSitemap } = require('next/dist/build/webpack/loaders/metadata/resolve-route-data.js');

const backend = vi.hoisted(() => ({
  failHome: false,
  vocabError: false,
  vocabData: [
    {
      slug: 'environment',
      title: 'Environment',
      articles: [
        { category: 'environment', slug: 'fossil-fuels', headword: 'fossil fuels' },
        { category: 'environment', slug: 'green energy', headword: 'green energy' },
      ],
    },
  ] as unknown,
}));

vi.mock('@/lib/commerce-api', () => ({ getCatalog: async () => ({ items: [] }) }));
vi.mock('@/lib/grammar-api', () => ({
  getHome: async () => {
    if (backend.failHome) throw new Error('home down');
    return { categories: [] };
  },
}));
vi.mock('@/lib/backend', () => ({ getPublicJson: async () => null }));
vi.mock('@/lib/vocabulary-api', () => ({
  getVocabularyCategories: async () => {
    if (backend.vocabError) throw new Error('vocab down');
    return backend.vocabData;
  },
}));

import sitemap from '@/app/sitemap';

afterEach(() => {
  backend.failHome = false;
  backend.vocabError = false;
});

describe('sitemap vocabulary integration & XML parsing (SEO-VOCAB-SITEMAP-1)', () => {
  test('renders valid parseable XML via DOMParser even if getHome() fails', async () => {
    backend.failHome = true;
    const entries = await sitemap();
    const xml = resolveSitemap(entries);

    expect(xml).not.toContain('&amp;amp;');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    expect(doc.querySelector('parsererror')).toBeNull();

    const locs = [...doc.querySelectorAll('url > loc')].map((el) => el.textContent);
    expect(locs).toContain('https://www.averlearning.com/vocabulary?cat=environment&slug=fossil-fuels');
    expect(locs).toContain('https://www.averlearning.com/vocabulary?cat=environment&slug=green%20energy');
  });

  test('skips vocabulary URLs gracefully when getVocabularyCategories throws', async () => {
    backend.vocabError = true;
    const entries = await sitemap();
    expect(entries.some((entry) => entry.url.includes('/vocabulary?'))).toBe(false);
    expect(entries.some((entry) => entry.url === 'https://www.averlearning.com/vocabulary')).toBe(true);
  });
});
