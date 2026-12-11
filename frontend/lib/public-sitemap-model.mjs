import { routeFor } from './route-registry.mjs';
import { normalizeVocabularyCategories } from './vocabulary-model.mjs';
import { entryHref } from './vocabulary-suggest.mjs';

const SITE_ORIGIN = 'https://www.averlearning.com';

export const STATIC_PUBLIC_PATHS = Object.freeze([
  { path: '/', changeFrequency: 'weekly', priority: 1 },
  { path: '/grammar', changeFrequency: 'weekly', priority: 0.9 },
  { path: '/grammar/exercises', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/vocabulary', changeFrequency: 'weekly', priority: 0.8 },
]);

// Library list pages (LIBRARY-0061 FR-062, G06-T17). Each joins the sitemap
// only once its page is `live` in the route registry, so the sitemap never
// lists a URL that answers 404 while T009/T011/T013 are pending.
// FR-062 is only partly met here: Speaking prompt pages and Writing guide
// articles have no public index endpoint yet (T013 / T011 add them); their
// readers join this model with those tasks.
export const LIBRARY_PUBLIC_PATHS = Object.freeze([
  { path: '/library', changeFrequency: 'weekly', priority: 0.8 },
  { path: '/library/writing-samples', changeFrequency: 'weekly', priority: 0.8 },
  { path: '/library/writing-guides', changeFrequency: 'weekly', priority: 0.7 },
  { path: '/library/speaking', changeFrequency: 'weekly', priority: 0.7 },
]);

// PUBLICSITE-0059 FR-019/029 (G05-T16). `/courses*` joins only when the build
// flag is on (the pages answer 404 otherwise); the legal pages join only when
// they are indexable (placeholder text stays out, see LEGAL_ROBOTS).
export const COURSES_PUBLIC_PATH = { path: '/courses', changeFrequency: 'weekly', priority: 0.9 };
export const LEGAL_PUBLIC_PATHS = Object.freeze([
  { path: '/terms', changeFrequency: 'yearly', priority: 0.3 },
  { path: '/privacy', changeFrequency: 'yearly', priority: 0.3 },
  { path: '/contact', changeFrequency: 'yearly', priority: 0.4 },
  { path: '/about', changeFrequency: 'yearly', priority: 0.4 },
]);

const WRITING_SAMPLE_PAGE = '/library/writing-samples/';
/** Backend index of published sets, `[{slug, updated_at}]` (routers/library.py). */
export const LIBRARY_SAMPLE_INDEX_PATH = '/api/library/writing-samples/index';

/** @param {string} path */
function isLiveRoute(path) {
  return routeFor(path)?.status === 'live';
}

/** A sample page path (any slug), for the route-registry `[slug]` entry. */
const SAMPLE_PAGE_PROBE = `${WRITING_SAMPLE_PAGE}x`;

/**
 * True when the Writing sample page route is live, so the sitemap route only
 * reads the index when its URLs could be listed.
 *
 * @param {(path: string) => boolean} [isLive]
 */
export function writingSamplePagesLive(isLive = isLiveRoute) {
  return isLive(SAMPLE_PAGE_PROBE);
}

function cleanSegment(value) {
  const segment = typeof value === 'string' ? value.trim() : '';
  return segment && !segment.includes('/') ? segment : '';
}

/**
 * Next 16.4.6 emits `<loc>${item.url}</loc>` without XML escaping in
 * `next/dist/build/webpack/loaders/metadata/resolve-route-data.js`, so query
 * strings containing `&` (`/vocabulary?cat=...&slug=...`) produce invalid XML
 * unless escaped here. Remove once Next escapes `<loc>` natively.
 * @param {string} url
 */
export function xmlEscapeUrl(url) {
  return String(url).replace(/[&<>"']/g, (ch) => (
    ch === '&' ? '&amp;'
      : ch === '<' ? '&lt;'
        : ch === '>' ? '&gt;'
          : ch === '"' ? '&quot;'
            : '&apos;'
  ));
}

function vocabularyCategoryList(vocabulary) {
  if (!Array.isArray(vocabulary)) return [];
  try {
    return normalizeVocabularyCategories(vocabulary);
  } catch {
    // Skip malformed/duplicate entries so one bad record does not drop all vocabulary URLs.
    return vocabulary.flatMap((rawCategory) => {
      if (!rawCategory || typeof rawCategory !== 'object') return [];
      const categorySlug = cleanSegment(rawCategory.slug);
      if (!categorySlug || !Array.isArray(rawCategory.articles)) return [];
      const articles = [];
      for (const rawArticle of rawCategory.articles) {
        if (!rawArticle || typeof rawArticle !== 'object') continue;
        const slug = cleanSegment(rawArticle.slug);
        const category = cleanSegment(rawArticle.category ?? categorySlug);
        if (!slug || !category) continue;
        articles.push({ category, slug });
      }
      return articles.length ? [{ slug: categorySlug, articles }] : [];
    });
  }
}

function lastModified(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed;
}

/** A full ISO timestamp (`updated_at` of the Library index) as a Date, else undefined. */
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed;
}

/**
 * Build only canonical, published public URLs: static roots, live Library
 * lists, Grammar articles from the Grammar home contract and published
 * Writing sample sets from `GET /api/library/writing-samples/index`
 * (`[{slug, updated_at}]`; null when it could not be read → no sample URL).
 *
 * @param {unknown} home
 * `commerce` (default off) adds `/courses` and one URL per entry of `courses`
 * (`GET /api/courses` items; null/unreadable → none); `legalIndexable`
 * (default off) adds the four legal pages.
 *
 * @param {{ writingSamples?: unknown, isLive?: (path: string) => boolean, commerce?: boolean, courses?: unknown, vocabulary?: unknown, legalIndexable?: boolean }} [library]
 */
export function buildPublicSitemap(
  home,
  { writingSamples = null, isLive = isLiveRoute, commerce = false, courses = null, vocabulary = null, legalIndexable = false } = {},
) {
  const statics = [
    ...STATIC_PUBLIC_PATHS,
    ...LIBRARY_PUBLIC_PATHS.filter(({ path }) => isLive(path)),
    ...(commerce ? [COURSES_PUBLIC_PATH] : []),
    ...(legalIndexable ? LEGAL_PUBLIC_PATHS : []),
  ];
  const entries = statics.map(({ path, ...metadata }) => ({
    url: new URL(path, SITE_ORIGIN).toString(),
    ...metadata,
  }));
  const seen = new Set(entries.map(({ url }) => url));
  const categories = Array.isArray(home?.categories) ? home.categories : [];

  for (const category of categories) {
    const categorySlug = cleanSegment(category?.slug);
    if (!categorySlug || !Array.isArray(category?.articles)) continue;
    for (const article of category.articles) {
      const slug = cleanSegment(article?.slug);
      if (!slug || article?.status === 'draft') continue;
      const url = new URL(
        `/grammar/${encodeURIComponent(categorySlug)}/${encodeURIComponent(slug)}`,
        SITE_ORIGIN,
      ).toString();
      if (seen.has(url)) continue;
      seen.add(url);
      const modified = lastModified(article?.last_updated);
      entries.push({
        url,
        changeFrequency: 'monthly',
        priority: 0.6,
        ...(modified ? { lastModified: modified } : {}),
      });
    }
  }

  // Writing sample pages (FR-062), only while the page route is live.
  const samples = Array.isArray(writingSamples) && writingSamplePagesLive(isLive) ? writingSamples : [];
  for (const sample of samples) {
    const slug = cleanSegment(sample?.slug);
    if (!slug) continue;
    const url = new URL(`${WRITING_SAMPLE_PAGE}${encodeURIComponent(slug)}`, SITE_ORIGIN).toString();
    if (seen.has(url)) continue;
    seen.add(url);
    const modified = timestamp(sample?.updated_at);
    entries.push({
      url,
      changeFrequency: 'monthly',
      priority: 0.6,
      ...(modified ? { lastModified: modified } : {}),
    });
  }

  // Course detail pages (FR-019), only with the commerce flag on.
  const items = commerce && Array.isArray(courses) ? courses : [];
  for (const course of items) {
    const slug = cleanSegment(course?.slug);
    if (!slug) continue;
    const url = new URL(`/courses/${encodeURIComponent(slug)}`, SITE_ORIGIN).toString();
    if (seen.has(url)) continue;
    seen.add(url);
    entries.push({ url, changeFrequency: 'weekly', priority: 0.8 });
  }

  // Vocabulary entries (SEO-VOCAB-SITEMAP-1): `/vocabulary?cat=<cat>&slug=<slug>`.
  for (const category of vocabularyCategoryList(vocabulary)) {
    const categorySlug = cleanSegment(category?.slug);
    if (!categorySlug || !Array.isArray(category?.articles)) continue;
    for (const word of category.articles) {
      const categoryName = cleanSegment(word?.category);
      const slug = cleanSegment(word?.slug);
      if (!categoryName || !slug) continue;
      const url = new URL(entryHref({ category: categoryName, slug }), SITE_ORIGIN).toString();
      if (seen.has(url)) continue;
      seen.add(url);
      entries.push({ url, changeFrequency: 'monthly', priority: 0.5 });
    }
  }

  return entries.map((entry) => ({ ...entry, url: xmlEscapeUrl(entry.url) }));
}
