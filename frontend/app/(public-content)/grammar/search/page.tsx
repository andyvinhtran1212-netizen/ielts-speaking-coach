/**
 * Grammar search — `/grammar/search` (LIBRARY-0061 T014 PR (c), FR-040).
 * Same URL, same `q`/`level`/`use` query and the same server-side filtering;
 * only the frame changes ("Bản in"). The query string stays the single source
 * of truth: the form is a plain GET, so Back/Forward and shared links rebuild
 * the same results on the server.
 */
import type { Metadata } from 'next';
import { Suspense } from 'react';

import { getSearch, type GrammarSearchWire } from '@/lib/grammar-api';
import { SubpageFrame, SubpageSkeleton } from '../subpage-frame';
import { GrammarSearchBody } from './grammar-search-view';

export const metadata: Metadata = {
  title: 'Tìm kiếm — Grammar Wiki — Aver Learning',
  robots: { index: false, follow: true },
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
type SearchArticle = GrammarSearchWire[number];

function matchesUse(article: SearchArticle, use: string) {
  if (!use) return true;
  if (use === 'speaking') return article.speaking_relevance === 'high';
  if (use === 'writing') return article.writing_relevance === 'high' || article.category === 'grammar-for-writing';
  if (use === 'reading') return article.category === 'grammar-for-reading';
  return true;
}

function ResultsSkeleton() {
  return <SubpageSkeleton id="search-skeleton" rows={4} />;
}

export async function SearchResults({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const raw = typeof params.q === 'string' ? params.q : '';
  const query = raw.trim();
  const level = typeof params.level === 'string' && ['beginner', 'intermediate', 'advanced'].includes(params.level)
    ? params.level : '';
  const use = typeof params.use === 'string' && ['speaking', 'writing', 'reading'].includes(params.use)
    ? params.use : '';

  const results = query ? await getSearch(query) : [];
  const articles: GrammarSearchWire = (results || []).filter((article) => {
    const levelMatches = !level || article.level?.toLowerCase() === level;
    return levelMatches && matchesUse(article, use);
  });

  return (
    <GrammarSearchBody
      title={query ? `Kết quả cho "${query}"` : 'Tìm kiếm Grammar'}
      raw={raw}
      query={query}
      level={level}
      use={use}
      countText={articles.length ? `${articles.length} kết quả` : ''}
      articles={articles}
    />
  );
}

export default function GrammarSearchPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <SubpageFrame crumbs={[{ label: 'Tìm kiếm' }]}>
      <Suspense fallback={<ResultsSkeleton />}>
        <SearchResults searchParams={searchParams} />
      </Suspense>
    </SubpageFrame>
  );
}
