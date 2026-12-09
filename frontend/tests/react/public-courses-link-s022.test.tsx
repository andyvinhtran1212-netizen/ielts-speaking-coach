import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('next/server', () => ({ connection: async () => {} }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('notFound'); },
  redirect: () => { throw new Error('redirect'); },
  permanentRedirect: () => { throw new Error('permanentRedirect'); },
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/backend', () => ({
  API_BASE: 'https://api.test',
  ABORT_MS: 5000,
  getPublicJson: vi.fn(async () => null),
}));
vi.mock('@/lib/writing-samples-list-model.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/writing-samples-list-model.mjs')>();
  return { ...actual, loadListState: vi.fn(async () => ({ items: [], total: 0, page: 1, page_size: 12, facets: { task: {}, question_type: {}, topic: {} }, topics: [] })) };
});
vi.mock('@/app/(public-library)/library/writing-guides/guides-data', () => ({
  loadGuideList: vi.fn(async () => ({ ok: true, data: { total: 0, groups: [] } })),
}));
vi.mock('@/app/(public-library)/library/speaking/speaking-data', () => ({
  SPEAKING_PATH: '/library/speaking',
  speakingHref: (slug: string) => `/library/speaking/${slug}`,
  getLibrary: vi.fn(async () => ({ ok: true, data: { topics: [], groups: [], total: 0 } })),
}));
vi.mock('@/app/(public-library)/library/speaking/speaking-filters', () => ({
  SpeakingFilters: () => <div>Filters</div>,
}));
vi.mock('@/lib/grammar-api', () => ({
  getHome: vi.fn(async () => null),
  getGroups: vi.fn(async () => null),
  getCategory: vi.fn(async () => null),
}));
vi.mock('@/app/(public-content)/grammar/grammar-home-mode', () => ({
  GrammarLearningDashboard: () => <div>Learning</div>,
  GrammarModeSwitcher: ({ reference }: { reference: ReactNode }) => <div>{reference}</div>,
}));
vi.mock('@/app/(public-content)/grammar/[category]/[slug]/save-control', () => ({
  SaveControl: () => <button type="button">Lưu bài</button>,
}));
vi.mock('@/app/(public-library)/library/writing-samples/writing-samples-browser', () => ({
  WritingSamplesBrowser: () => <div>Browser</div>,
  WritingSamplesSkeleton: () => <div>Loading…</div>,
}));
vi.mock('@/app/(public-library)/library/writing-guides/guides-list', () => ({
  GuideGroups: () => <div>Groups</div>,
  GuidesError: () => <div>Error</div>,
  GuidesSkeleton: () => <div>Loading…</div>,
  Intro: () => <div>Intro</div>,
}));

import WritingSamplesPage from '@/app/(public-library)/library/writing-samples/page';
import WritingGuidesPage from '@/app/(public-library)/library/writing-guides/page';
import SpeakingLibraryPage from '@/app/(public-library)/library/speaking/page';
import { GuideArticle } from '@/app/(public-library)/library/writing-guides/[slug]/guide-article';
import GrammarHomePage from '@/app/(public-content)/grammar/page';
import { ArticleShell, type GrammarArticle } from '@/app/(public-content)/grammar/[category]/[slug]/page-shell';
import { VocabularyCourseLine } from '@/app/(public-content)/vocabulary/vocabulary-course-line';
import type { GuideDetail } from '@/app/(public-library)/library/writing-guides/guides-data';

const GUIDE: GuideDetail = {
  slug: 'mo-bai-discussion',
  title: 'Mở bài discussion',
  summary: 'Tóm tắt ngắn.',
  reading_minutes: 4,
  groups: [{ id: 'task2', label: 'Task 2' }],
  updated_at: '2026-11-20T08:00:00+00:00',
  toc: [{ id: 's1', label: 'Phần 1' }],
  html: '<p>Nội dung</p>',
  prev: null,
  next: null,
};

const GRAMMAR_ARTICLE: GrammarArticle = {
  slug: 'passive-voice',
  category: 'sentence-structures',
  title: 'Passive Voice — Câu bị động',
  summary: 'Tóm tắt.',
  level: 'intermediate',
  difficulty: 'intermediate',
  band_relevance: ['6.0'],
  speaking_relevance: 'high',
  writing_relevance: 'high',
  pathways: ['grammar-for-ielts-writing'],
  common_error_tags: [],
  tags: ['passive'],
  order: 6,
  reading_time: 6,
  last_updated: '2026-12-06',
  status: 'complete',
  html: '<p>Nội dung.</p>',
  word_count: 600,
  toc: [{ id: 's1', name: 'Cấu trúc', depth: 0 }],
  anchors: [],
  learning_blocks: [],
  prerequisites: [],
  compare_with: [],
  related_pages: [],
  next_articles: [],
  prerequisite_articles: [],
  group_number: 3,
  group_article_number: 6,
  prev_article: null,
  next_article: null,
  quizzes: [],
};

afterEach(() => {
  cleanup();
  delete process.env.AVER_PUBLIC_COMMERCE;
});

describe('K-D52-S022: public library/grammar/vocabulary course links hide when AVER_PUBLIC_COMMERCE is off and point to /courses when on', () => {
  const ssrCases: Array<{ name: string; label: string; renderNode: () => ReactNode }> = [
    { name: 'writing-samples index', label: 'Xem các khoá học', renderNode: () => <WritingSamplesPage searchParams={Promise.resolve({})} /> },
    { name: 'writing-guides index', label: 'Xem các khoá học', renderNode: () => <WritingGuidesPage /> },
    { name: 'speaking index', label: 'Xem các khoá', renderNode: () => <SpeakingLibraryPage searchParams={Promise.resolve({})} /> },
    { name: 'grammar index', label: 'Xem các khoá học', renderNode: () => <GrammarHomePage searchParams={Promise.resolve({})} /> },
  ];

  it.each(ssrCases)('$name (SSR) hides CourseLinkLine when AVER_PUBLIC_COMMERCE is off and links to "/courses" when AVER_PUBLIC_COMMERCE=1', ({ label, renderNode }) => {
    delete process.env.AVER_PUBLIC_COMMERCE;
    const offContainer = document.createElement('div');
    offContainer.innerHTML = renderToStaticMarkup(renderNode());
    expect(offContainer.querySelector('[data-course-link]')).toBeNull();
    expect([...offContainer.querySelectorAll('a')].some((a) => a.textContent === label)).toBe(false);

    process.env.AVER_PUBLIC_COMMERCE = '1';
    const onContainer = document.createElement('div');
    onContainer.innerHTML = renderToStaticMarkup(renderNode());
    expect(onContainer.querySelector('[data-course-link]')).not.toBeNull();
    expect([...onContainer.querySelectorAll('a')].find((a) => a.textContent === label)?.getAttribute('href')).toBe('/courses');
  });

  const rtlCases: Array<{ name: string; renderNode: () => ReactNode }> = [
    { name: 'writing-guide article', renderNode: () => <GuideArticle guide={GUIDE} sampleLive /> },
    { name: 'grammar article', renderNode: () => <ArticleShell article={GRAMMAR_ARTICLE} /> },
    { name: 'vocabulary course line', renderNode: () => <VocabularyCourseLine /> },
  ];

  it.each(rtlCases)('$name hides CourseLinkLine when AVER_PUBLIC_COMMERCE is off and links to "/courses" when AVER_PUBLIC_COMMERCE=1', ({ renderNode }) => {
    delete process.env.AVER_PUBLIC_COMMERCE;
    const view = render(renderNode());
    expect(screen.queryByRole('link', { name: 'Xem các khoá học' })).toBeNull();
    expect(view.container.querySelector('[data-course-link]')).toBeNull();

    view.unmount();
    process.env.AVER_PUBLIC_COMMERCE = '1';
    render(renderNode());
    expect(screen.getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
  });
});
