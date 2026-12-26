import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navState = vi.hoisted(() => ({
  pathname: '/grammar',
  search: '',
  redirectedTo: [] as string[],
}));
const sleepHook = vi.hoisted(() => ({
  sleep: undefined as ((ms: number) => Promise<void>) | undefined,
  calls: [] as Array<{ what: string; signal?: AbortSignal }>,
}));
vi.mock('@/lib/when-global-ready.mjs', async () => {
  const actual = await vi.importActual<typeof import('@/lib/when-global-ready.mjs')>(
    '@/lib/when-global-ready.mjs',
  );
  return {
    ...actual,
    whenGlobalReady: (ready: () => boolean, what: string, opts: Record<string, unknown> = {}) => {
      sleepHook.calls.push({ what, signal: opts.signal as AbortSignal | undefined });
      return actual.whenGlobalReady(ready, what, {
        ...opts,
        ...(sleepHook.sleep ? { sleep: sleepHook.sleep } : {}),
      });
    },
  };
});
vi.mock('next/navigation', () => ({
  usePathname: () => navState.pathname,
  useSearchParams: () => new URLSearchParams(navState.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  redirect: (url: string) => {
    navState.redirectedTo.push(url);
    throw Object.assign(new Error(`NEXT_REDIRECT:${url}`), { url });
  },
}));
vi.mock('@/lib/grammar-api', () => ({
  getHome: async () => ({ featured_articles: [] }),
  getGroups: async () => [],
  getCategory: async () => null,
}));
vi.mock('@/lib/vocabulary-api', () => ({
  getVocabularyCategories: async () => [],
  getVocabularyDirectory: async () => ({ categories: [], items: [], total: 0, offset: 0, limit: 50 }),
  getVocabularyArticle: async () => null,
  getAllVocabularyWords: async () => [],
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('next/server', () => ({ connection: async () => undefined }));
vi.mock('@/components/ui/shell/site-operator-footer-slot', () => ({ SiteOperatorFooterSlot: () => null }));

import PublicContentLayout from '@/app/(public-content)/layout';
import GrammarHomePage from '@/app/(public-content)/grammar/page';
import GrammarComparePage from '@/app/(public-content)/grammar/compare/page';
import ArticleLoading from '@/app/(public-content)/grammar/[category]/[slug]/loading';
import { ArticleShell, type GrammarArticle } from '@/app/(public-content)/grammar/[category]/[slug]/page-shell';
import { SaveControl } from '@/app/(public-content)/grammar/[category]/[slug]/save-control';
import GrammarNotFound from '@/app/(public-content)/grammar/not-found';
import { SubpageFrame } from '@/app/(public-content)/grammar/subpage-frame';
import VocabularyPage from '@/app/(public-content)/vocabulary/page';

let session: any = null;
const getWith = vi.fn();

const meBody = (over: object = {}) => ({
  id: 'u1',
  email: 'hocvien@example.test',
  display_name: 'Nguyễn Minh',
  avatar_url: null,
  role: 'student',
  is_active: true,
  onboarding_completed: true,
  target_band: null,
  exam_date: null,
  self_level: null,
  preferred_topics: [],
  permissions: [],
  vocab_bank_enabled: false,
  d1_enabled: false,
  d3_enabled: false,
  flashcard_enabled: false,
  vocab_curated_enabled: false,
  ...over,
});

const SAMPLE_ARTICLE: GrammarArticle = {
  slug: 'present-simple',
  title: 'Thì hiện tại đơn',
  subtitle: 'Present Simple',
  category: 'tenses',
  level: 'beginner',
  reading_time: 5,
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
  group_number: 1,
  group_article_number: 1,
  prev_article: null,
  next_article: null,
  quizzes: [],
};

describe('K-D52-S062: (public-content) uses LibraryFrame instead of <aver-chrome>', () => {
  beforeEach(() => {
    sleepHook.sleep = undefined;
    sleepHook.calls = [];
    navState.pathname = '/grammar';
    navState.search = '';
    navState.redirectedTo = [];
    window.history.replaceState(null, '', '/grammar');
    session = null;
    getWith.mockReset();
    getWith.mockResolvedValue(meBody());
    Object.assign(window, {
      api: { getWith },
      aver: { reportError: vi.fn() },
      getSupabase: () => ({
        auth: {
          getSession: async () => ({ data: { session } }),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        },
      }),
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    delete (window as any).api;
    delete (window as any).aver;
    delete (window as any).getSupabase;
  });

  it('PublicContentLayout wraps Grammar pages in LibraryFrame (PublicShell for guest) with 0 <aver-chrome> and 1 <main>', async () => {
    const view = render(
      <PublicContentLayout>
        <SubpageFrame crumbs={[{ label: 'Tìm kiếm' }]}>
          <div id="search-container">Nội dung Grammar</div>
        </SubpageFrame>
      </PublicContentLayout>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(view.container.querySelector('aver-chrome')).toBeNull();
    expect(screen.getAllByRole('main')).toHaveLength(1);
    const nav = screen.getByRole('navigation', { name: 'Khu công khai' });
    expect(within(nav).getByRole('link', { name: 'Thư viện' }).getAttribute('aria-current')).toBe('page');
    expect(within(nav).getByRole('link', { name: 'Khoá học' })).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Đăng nhập' }).length).toBeGreaterThan(0);
    expect(screen.getByText('Nội dung Grammar')).toBeTruthy();
  });

  it('PublicContentLayout switches signed-in visitor on /vocabulary to LearnerShell with Thư viện active and renders ArticleShell with 1 <main>', async () => {
    navState.pathname = '/vocabulary';
    window.history.replaceState(null, '', '/vocabulary');
    session = { user: { id: 'u1', email: 'hocvien@example.test' } };
    const view = render(
      <PublicContentLayout>
        <ArticleShell article={SAMPLE_ARTICLE} />
      </PublicContentLayout>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(view.container.querySelector('aver-chrome')).toBeNull();
    expect(screen.getAllByRole('main')).toHaveLength(1);
    const nav = screen.getByRole('navigation', { name: 'Mục chính' });
    expect(within(nav).getByRole('link', { name: 'Thư viện' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Tài khoản: Nguyễn Minh' })).toBeTruthy();
    expect(view.container.querySelector('#article-container')).not.toBeNull();
  });

  it('GrammarHomePage and VocabularyPage SSR shells render inside LibraryFrame without <aver-chrome> or extra <main>', () => {
    const grammarHtml = renderToStaticMarkup(
      <PublicContentLayout>
        <GrammarHomePage searchParams={Promise.resolve({})} />
      </PublicContentLayout>,
    );
    const grammarDoc = new DOMParser().parseFromString(grammarHtml, 'text/html');
    expect(grammarDoc.querySelector('aver-chrome')).toBeNull();
    expect(grammarDoc.querySelectorAll('main')).toHaveLength(1);
    expect(grammarDoc.querySelector('h1')?.textContent).toBe('Grammar Wiki');

    const vocabHtml = renderToStaticMarkup(
      <PublicContentLayout>
        <VocabularyPage searchParams={Promise.resolve({})} />
      </PublicContentLayout>,
    );
    const vocabDoc = new DOMParser().parseFromString(vocabHtml, 'text/html');
    expect(vocabDoc.querySelector('aver-chrome')).toBeNull();
    expect(vocabDoc.querySelectorAll('main')).toHaveLength(1);
  });

  it('GrammarNotFound embedded inside PublicContentLayout keeps a single <main> landmark', async () => {
    render(
      <PublicContentLayout>
        <GrammarNotFound />
      </PublicContentLayout>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Trang này không còn ở đây' }).id).toBe('not-found-title');
  });

  it('ArticleLoading streams cleanly inside PublicContentLayout with 1 <main> and 0 <aver-chrome>', async () => {
    const view = render(
      <PublicContentLayout>
        <ArticleLoading />
      </PublicContentLayout>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(view.container.querySelector('aver-chrome')).toBeNull();
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toContain('Đang tải bài Grammar');
  });

  it('preserves RedirectNotice across missing-slug compare redirect -> Grammar Wiki once, clears ?notice=, and keeps 1 <main>', async () => {
    // 1) Missing slug on /grammar/compare redirects to /grammar?notice=lien-ket-thieu.
    await expect(async () => {
      const compareElement = GrammarComparePage({ searchParams: Promise.resolve({}) });
      const suspenseEl = (compareElement.props as { children: any }).children;
      const bodyEl = (suspenseEl.props as { children: any }).children;
      await bodyEl.type(bodyEl.props);
    }).rejects.toThrow('NEXT_REDIRECT:/grammar?notice=lien-ket-thieu');
    expect(navState.redirectedTo).toEqual(['/grammar?notice=lien-ket-thieu']);

    // 2) Signed-in visitor lands on /grammar?notice=lien-ket-thieu inside PublicContentLayout:
    // Notice renders once, `?notice=` is stripped, 1 <main> is kept even after LibraryFrame switches to LearnerShell.
    session = { user: { id: 'u1', email: 'hocvien@example.test' } };
    navState.pathname = '/grammar';
    navState.search = 'notice=lien-ket-thieu';
    window.history.replaceState(null, '', '/grammar?notice=lien-ket-thieu');

    const view = render(
      <PublicContentLayout>
        <SubpageFrame crumbs={[{ label: 'Grammar Wiki' }]}>
          <div id="grammar-wiki-landing">Grammar Wiki</div>
        </SubpageFrame>
      </PublicContentLayout>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(view.container.querySelector('aver-chrome')).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Mục chính' })).toBeTruthy();
    const noticeBanner = view.container.querySelector('.av-redirect-notice[role="status"]');
    expect(noticeBanner?.textContent).toContain(
      'Liên kết bạn vừa mở chưa đủ thông tin nên bạn được đưa về Grammar Wiki.',
    );
    const notices = screen.getAllByText(
      /Liên kết bạn vừa mở chưa đủ thông tin nên bạn được đưa về Grammar Wiki\./,
    );
    expect(notices).toHaveLength(1);
    expect(window.location.pathname + window.location.search).toBe('/grammar');

    // 3) Navigating away hides the notice and returning to /grammar does not repeat it.
    navState.pathname = '/grammar/exercises';
    navState.search = '';
    window.history.replaceState(null, '', '/grammar/exercises');
    view.rerender(
      <PublicContentLayout>
        <div>Exercises page</div>
      </PublicContentLayout>,
    );
    expect(screen.queryByText(/Grammar Wiki\./)).toBeNull();

    navState.pathname = '/grammar';
    window.history.replaceState(null, '', '/grammar');
    view.rerender(
      <PublicContentLayout>
        <SubpageFrame crumbs={[{ label: 'Grammar Wiki' }]}>
          <div id="grammar-wiki-landing">Grammar Wiki</div>
        </SubpageFrame>
      </PublicContentLayout>,
    );
    expect(
      screen.queryByText(/Liên kết bạn vừa mở chưa đủ thông tin nên bạn được đưa về Grammar Wiki\./),
    ).toBeNull();
  });

  it('shows RedirectNotice on /grammar/exercises?notice=lien-ket-thieu, cleans URL, and closes on Đóng', async () => {
    navState.pathname = '/grammar/exercises';
    navState.search = 'topic=tenses&notice=lien-ket-thieu';
    window.history.replaceState(null, '', '/grammar/exercises?topic=tenses&notice=lien-ket-thieu');

    render(
      <PublicContentLayout>
        <SubpageFrame crumbs={[{ label: 'Bài luyện' }]}>
          <div>Exercises content</div>
        </SubpageFrame>
      </PublicContentLayout>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(
      screen.getByText(/Liên kết bạn vừa mở chưa đủ thông tin nên bạn được đưa về trang bài tập ngữ pháp\./),
    ).toBeTruthy();
    expect(`${window.location.pathname}${window.location.search}`).toBe('/grammar/exercises?topic=tenses');

    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }));
    expect(
      screen.queryByText(/Liên kết bạn vừa mở chưa đủ thông tin nên bạn được đưa về trang bài tập ngữ pháp\./),
    ).toBeNull();
  });

  it('SaveControl aborts whenGlobalReady on unmount so window is never touched afterward', async () => {
    let windowReads = 0;
    let resumeSleep: (() => void) | undefined;
    sleepHook.sleep = () => new Promise<void>((resolve) => {
      resumeSleep = resolve;
    });
    const reportError = (window as any).aver.reportError as ReturnType<typeof vi.fn>;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      get() {
        windowReads += 1;
        return undefined;
      },
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      get() {
        windowReads += 1;
        return undefined;
      },
    });

    const view = render(<SaveControl slug="present-simple" />);
    await act(async () => {
      await Promise.resolve();
    });

    const saveCall = sleepHook.calls.find((c) => c.what === 'window.api (nút Lưu bài)');
    expect(saveCall?.signal).toBeDefined();
    expect(saveCall?.signal?.aborted).toBe(false);
    expect(resumeSleep).toBeTypeOf('function');

    windowReads = 0;
    view.unmount();
    expect(saveCall?.signal?.aborted).toBe(true);

    resumeSleep?.();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(windowReads).toBe(0);
    expect(reportError).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });
});
