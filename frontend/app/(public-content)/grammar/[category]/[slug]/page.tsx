// Pilot 2 — public grammar article. CUTOVER (prep): canonical
// /grammar/:category/:slug is now this Next app route; the legacy rewrite
// was removed atomically in the same change (route-ownership check enforces
// the pairing).
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';

import { getArticle } from '@/lib/grammar-api';
import { grammarBreadcrumbJsonLd, serializeJsonLd } from '@/lib/grammar-breadcrumb.mjs';
import { grammarMetaDescription } from '@/lib/grammar-meta-description.mjs';
import { grammarSource } from '@/lib/grammar-navigation-context.mjs';
import { categoryLabel } from '../../subpage-frame';
import { ArticleShell } from './page-shell';
import { ArticleBehavior } from './article-behavior';

// ADR-008 §3: this route's uncached SSR fetch hits the FastAPI backend on
// Railway in Singapore (x-railway-edge: sin1), so the Vercel function must run
// in Singapore too (else the default US-East region makes every uncached
// render a cross-Pacific round-trip). The function region is set project-wide
// in vercel.json `regions: ["sin1"]` — NOT via `preferredRegion` here, which
// is an EDGE-runtime-only segment config (ignored on this Node route; review
// #757). sin1 is optimal for both the backend AND the users (Vietnam ≈ 30ms).

type Params = {
  params: Promise<{ category: string; slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { category, slug } = await params;
  const article = await getArticle(category, slug);
  // notFound() HERE, in metadata, is what makes a missing article carry
  // `robots: noindex` + the 404 body.
  //
  // MEASURED ON PRODUCTION 2026-07-28 (do NOT re-promise a hard 404 here):
  // under cacheComponents/PPR this route answers **HTTP 200** for every
  // missing article — the prerendered shell is served from cache
  // (`x-nextjs-prerender: 1`) before this ever runs, so the status is already
  // committed. Verified identical for a bad slug AND a bad category; there is
  // no category-dependent path (get_article() returns None for both).
  // The contract here: 404 body + noindex, so nothing gets indexed.
  //
  // The HARD 404 (content audit 2026-10-27) is decided before render by
  // `proxy.ts`, which rewrites keys missing from the backend article list to a
  // path no route matches (the root 404). When the list is unavailable it
  // checks the article endpoint for a 404 before rendering (PC-J526).
  // This remains a guard if the article disappears after the proxy check.
  if (!article) notFound();
  // Mô tả lấy từ summary của bài qua grammarMetaDescription (<= 160 ký tự);
  // khuôn cũ chỉ là dự phòng khi summary rỗng. Không khai openGraph ở đây để
  // layout.tsx tự dẫn og:description theo description của từng bài.
  return {
    title: `${article.title} — IELTS Grammar | Aver Learning`,
    description: grammarMetaDescription(article.summary, article.title),
    alternates: { canonical: `/grammar/${encodeURIComponent(category)}/${encodeURIComponent(slug)}` },
  };
}

export default async function GrammarArticlePage({ params, searchParams }: Params) {
  const { category, slug } = await params;
  const article = await getArticle(category, slug); // memoized — same fetch as metadata
  if (!article) notFound();
  const source = grammarSource(await searchParams);
  const articleCategory = article.category || category;
  const articleSlug = article.slug || slug;
  const breadcrumbJsonLd = serializeJsonLd(
    grammarBreadcrumbJsonLd({
      category: articleCategory,
      slug: articleSlug,
      title: article.title,
      categoryText: categoryLabel(articleCategory),
    }),
  );

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: breadcrumbJsonLd }}
      />
      <ArticleShell article={article} source={source} />
      <ArticleBehavior slug={article.slug} category={article.category} />
    </>
  );
}
