import type { MetadataRoute } from 'next';

import { getPublicJson } from '@/lib/backend';
import { getCatalog } from '@/lib/commerce-api';
import { getHome } from '@/lib/grammar-api';
import { publicCommerceEnabled } from '@/lib/public-commerce.mjs';
import { getVocabularyCategories } from '@/lib/vocabulary-api';
import { LEGAL_ROBOTS } from '@/app/(public-v2)/legal-content';
import { buildPublicSitemap, LIBRARY_SAMPLE_INDEX_PATH, writingSamplePagesLive } from '@/lib/public-sitemap-model.mjs';

/** Published Writing sample sets for the sitemap (LIBRARY-0061 FR-062); unreadable → null, skipped. */
async function writingSampleIndex(): Promise<unknown> {
  // No backend call while the sample page is not live: its URLs would be dropped anyway.
  if (!writingSamplePagesLive()) return null;
  try {
    return await getPublicJson(LIBRARY_SAMPLE_INDEX_PATH);
  } catch {
    return null;
  }
}

/** Public course slugs (FR-019); flag off or backend error → null, skipped like Grammar. */
async function courseItems(): Promise<unknown> {
  if (!publicCommerceEnabled()) return null;
  try {
    return (await getCatalog()).items;
  } catch {
    return null;
  }
}

/** Public vocabulary categories with article summaries; backend error -> null, skipped. */
async function vocabularyCategories(): Promise<unknown> {
  try {
    return await getVocabularyCategories();
  } catch {
    return null;
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const writingSamples = await writingSampleIndex();
  const options = {
    writingSamples,
    commerce: publicCommerceEnabled(),
    courses: await courseItems(),
    vocabulary: await vocabularyCategories(),
    legalIndexable: LEGAL_ROBOTS.index as boolean,
  };
  try {
    return buildPublicSitemap(await getHome(), options) as MetadataRoute.Sitemap;
  } catch {
    // Metadata must remain available during a temporary backend outage. The
    // cache-backed Grammar pages still fail honestly through their boundary;
    // sitemap falls back to stable public roots rather than returning 500.
    return buildPublicSitemap(null, options) as MetadataRoute.Sitemap;
  }
}
