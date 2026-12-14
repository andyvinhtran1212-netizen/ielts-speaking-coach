import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Plain state instead of vi.fn: the catalogue read is replaced per case.
const catalog = vi.hoisted(() => ({
  reads: 0,
  read: async (): Promise<{ items: { slug: string }[] }> => ({ items: [] }),
}));
vi.mock('@/lib/commerce-api', () => ({
  getCatalog: () => {
    catalog.reads += 1;
    return catalog.read();
  },
}));
vi.mock('@/lib/grammar-api', () => ({ getHome: async () => ({ categories: [] }) }));
vi.mock('@/lib/backend', () => ({ getPublicJson: async () => null }));
vi.mock('@/lib/vocabulary-api', () => ({ getVocabularyCategories: async () => null }));

import robots from '@/app/robots';
import sitemap from '@/app/sitemap';
import { LEGAL_ROBOTS } from '@/app/(public-v2)/legal-content';

const pathsOf = (entries: { url: string }[]) => entries.map(({ url }) => new URL(url).pathname);

describe('sitemap route', () => {
  const saved = process.env.AVER_PUBLIC_COMMERCE;
  beforeEach(() => {
    catalog.reads = 0;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AVER_PUBLIC_COMMERCE;
    else process.env.AVER_PUBLIC_COMMERCE = saved;
  });

  test('flag off: no /courses* and the catalogue is not even requested', async () => {
    delete process.env.AVER_PUBLIC_COMMERCE;
    const list = pathsOf(await sitemap());
    expect(list.some((p) => p.startsWith('/courses'))).toBe(false);
    expect(catalog.reads).toBe(0);
  });

  test('flag on: /courses and each catalogue slug', async () => {
    process.env.AVER_PUBLIC_COMMERCE = '1';
    catalog.read = async () => ({ items: [{ slug: 'ielts-7' }] });
    const list = pathsOf(await sitemap());
    expect(list).toContain('/courses');
    expect(list).toContain('/courses/ielts-7');
  });

  test('flag on, catalogue read fails: sitemap still answers with /courses only', async () => {
    process.env.AVER_PUBLIC_COMMERCE = '1';
    catalog.read = async () => {
      throw new Error('backend down');
    };
    const list = pathsOf(await sitemap());
    expect(list).toContain('/courses');
    expect(list.filter((p) => p.startsWith('/courses/'))).toEqual([]);
  });

  test('legal pages follow LEGAL_ROBOTS.index (placeholders stay out)', async () => {
    delete process.env.AVER_PUBLIC_COMMERCE;
    const list = pathsOf(await sitemap());
    for (const p of ['/terms', '/privacy', '/contact', '/about']) {
      expect(list.includes(p)).toBe(LEGAL_ROBOTS.index);
    }
  });
});

describe('robots route', () => {
  const rules = () => robots().rules as { allow: string[]; disallow: string[] };

  test('blocks enrol, activate, account and the enrol page under /courses', () => {
    const { disallow } = rules();
    for (const p of ['/enroll', '/account', '/activate', '/courses/*/enroll']) expect(disallow).toContain(p);
  });

  test('never blocks /courses itself, and allows the public pages', () => {
    const { allow, disallow } = rules();
    for (const d of disallow) {
      expect('/courses'.startsWith(d.replace(/\*.*$/, '')) && d !== '/courses/*/enroll').toBe(false);
    }
    for (const p of ['/courses', '/terms', '/privacy', '/contact', '/about']) expect(allow).toContain(p);
  });
});
