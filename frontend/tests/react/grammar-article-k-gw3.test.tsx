import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const grammarApiState = vi.hoisted(() => ({
  getArticle: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('@/lib/grammar-api', () => ({
  getArticle: (...args: unknown[]) => grammarApiState.getArticle(...args),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/app/(public-content)/grammar/[category]/[slug]/save-control', () => ({
  SaveControl: () => <button type="button">Lưu bài</button>,
}));

import GrammarArticlePage, { generateMetadata } from '@/app/(public-content)/grammar/[category]/[slug]/page';
import { ArticleBehavior, GrammarCheckBehavior } from '@/app/(public-content)/grammar/[category]/[slug]/article-behavior';
import { ArticleShell, articleToc, type GrammarArticle } from '@/app/(public-content)/grammar/[category]/[slug]/page-shell';

afterEach(() => {
  grammarApiState.getArticle.mockReset();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).getSupabase;
  delete (window as any).api;
  window.history.replaceState(null, '', '/');
});

function makeArticle(overrides: Partial<GrammarArticle> = {}): GrammarArticle {
  return {
    slug: 'passive-voice',
    category: 'sentence-structures',
    title: 'Passive Voice — Câu bị động',
    summary: 'Tóm tắt ngắn.',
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
    html: '<h2 id="tom-tat">Tóm tắt</h2><p>Nội dung.</p><h2 id="cau-truc"><span class="gw-section-num" aria-hidden="true">1</span> Cấu trúc</h2>',
    word_count: 1200,
    toc: [
      { id: 'tom-tat', name: 'Tóm tắt', depth: 0 },
      { id: 'cau-truc', name: 'Cấu trúc', depth: 0 },
      { id: 'sub', name: 'Chi tiết', depth: 1 },
      { id: 'tu-kiem-tra', name: 'Tự kiểm tra', depth: 0 },
    ],
    anchors: [],
    learning_blocks: [],
    prerequisites: ['parts-of-speech', 'verbs'],
    compare_with: [],
    related_pages: [],
    next_articles: [],
    prerequisite_articles: [
      { slug: 'parts-of-speech', category: 'foundations', title: 'Parts of Speech — Từ loại' },
      { slug: 'verbs', category: 'parts-of-speech', title: 'Verbs — Động từ' },
    ],
    group_number: 3,
    group_article_number: 6,
    group_slug: 'sentence-structures',
    group_title: 'Cấu trúc câu',
    prev_article: null,
    next_article: null,
    ...overrides,
  };
}

describe('K-GW3 M4: articleToc skips Tóm tắt numbering', () => {
  it('omits section number on Tóm tắt and numbers remaining top-level H2s from 1', () => {
    const items = articleToc([
      { id: 'tom-tat', name: 'Tóm tắt', depth: 0 },
      { id: 'cau-truc', name: 'Cấu trúc', depth: 0 },
      { id: 'sub', name: 'Chi tiết', depth: 1 },
      { id: 'tu-kiem-tra', name: 'Tự kiểm tra', depth: 0 },
    ]);
    expect(items).toEqual([
      { id: 'tom-tat', label: 'Tóm tắt' },
      { id: 'cau-truc', label: 'Cấu trúc', n: '1' },
      { id: 'tu-kiem-tra', label: 'Tự kiểm tra', n: '2' },
    ]);
  });
});

describe('K-GW3 M5: ArticleShell header meta, relevance, and prerequisites', () => {
  it('renders group position, Speaking/Writing relevance, and Nên đọc trước links', () => {
    render(<ArticleShell article={makeArticle()} source="learning" />);
    const meta = document.getElementById('article-meta');
    expect(meta?.textContent).toContain('Bài 3.6 trong nhóm 3');
    expect(meta?.textContent).toContain('dùng nhiều trong Writing và Speaking');

    const prereq = document.getElementById('article-prerequisites');
    expect(prereq?.textContent).toContain('Nên đọc trước:');
    const link1 = screen.getByRole('link', { name: 'Parts of Speech' });
    const link2 = screen.getByRole('link', { name: 'Verbs' });
    expect(link1.getAttribute('href')).toBe('/grammar/foundations/parts-of-speech?from=learning');
    expect(link2.getAttribute('href')).toBe('/grammar/parts-of-speech/verbs?from=learning');
  });

  it('omits prerequisites line when prerequisite_articles is empty', () => {
    render(<ArticleShell article={makeArticle({ prerequisite_articles: [], group_number: null, group_article_number: null })} />);
    expect(document.getElementById('article-prerequisites')).toBeNull();
    expect(document.getElementById('article-meta')?.textContent).not.toContain('trong nhóm');
  });

  it('renders the 4 shared breadcrumb items matching the JSON-LD order', () => {
    render(<ArticleShell article={makeArticle()} />);
    const trailLinks = Array.from(document.querySelectorAll('#breadcrumb nav[aria-label="Vị trí trang"] a'));
    expect(trailLinks.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Thư viện', '/library'],
      ['Grammar Wiki', '/grammar'],
      ['Sentence structures', '/grammar?category=sentence-structures'],
    ]);
    const current = document.querySelector('#breadcrumb nav[aria-label="Vị trí trang"] [aria-current="page"]');
    expect(current?.textContent).toBe('Passive Voice');
  });
});

describe('GW-META-DESC-1: GrammarArticlePage metadata & BreadcrumbList JSON-LD', () => {
  it('generateMetadata uses summary without setting openGraph and falls back only when summary is blank', async () => {
    grammarApiState.getArticle.mockResolvedValueOnce(makeArticle({
      summary: '  Tóm tắt\ncâu bị động trong IELTS Writing và Speaking.  ',
    }));
    const metaWithSummary = await generateMetadata({
      params: Promise.resolve({ category: 'sentence-structures', slug: 'passive-voice' }),
      searchParams: Promise.resolve({}),
    });
    expect(metaWithSummary.description).toBe('Tóm tắt câu bị động trong IELTS Writing và Speaking.');
    expect(metaWithSummary.openGraph).toBeUndefined();
    expect(metaWithSummary.alternates?.canonical).toBe('/grammar/sentence-structures/passive-voice');

    grammarApiState.getArticle.mockResolvedValueOnce(makeArticle({ summary: '   ' }));
    const metaFallback = await generateMetadata({
      params: Promise.resolve({ category: 'sentence-structures', slug: 'passive-voice' }),
      searchParams: Promise.resolve({}),
    });
    expect(metaFallback.description).toBe(
      'Học Passive Voice — Câu bị động để cải thiện IELTS Speaking và Writing. Ví dụ thực tế, bài tập, và lời giải thích dễ hiểu.',
    );
  });

  it('renders one BreadcrumbList script when article exists and triggers notFound when missing', async () => {
    grammarApiState.getArticle.mockResolvedValueOnce(null);
    await expect(GrammarArticlePage({
      params: Promise.resolve({ category: 'sentence-structures', slug: 'missing' }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow('NEXT_NOT_FOUND');

    grammarApiState.getArticle.mockResolvedValueOnce(makeArticle({
      title: 'Passive Voice </script><script>alert(1)</script> — Câu bị động',
    }));
    const element = await GrammarArticlePage({
      params: Promise.resolve({ category: 'sentence-structures', slug: 'passive-voice' }),
      searchParams: Promise.resolve({}),
    });
    const { container } = render(element);
    const scripts = container.querySelectorAll('script[type="application/ld+json"]');
    expect(scripts).toHaveLength(1);
    const rawHtml = scripts[0].innerHTML;
    expect(rawHtml.includes('</script>')).toBe(false);
    expect(rawHtml.includes('\\u003c/script>')).toBe(true);
    const parsed = JSON.parse(rawHtml);
    expect(parsed).toEqual({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Thư viện', item: 'https://www.averlearning.com/library' },
        { '@type': 'ListItem', position: 2, name: 'Grammar Wiki', item: 'https://www.averlearning.com/grammar' },
        { '@type': 'ListItem', position: 3, name: 'Sentence structures', item: 'https://www.averlearning.com/grammar?category=sentence-structures' },
        { '@type': 'ListItem', position: 4, name: 'Passive Voice </script><script>alert(1)</script>', item: 'https://www.averlearning.com/grammar/sentence-structures/passive-voice' },
      ],
    });
  });
});

describe('K-GW3 M1: Tự kiểm tra cluster batch grading, Xem đáp án toggle, and KP evidence', () => {
  const clusterHtml = `
    <section class="gw-lab gw-lab--check" data-learning-block="precheck-1">
      <div class="gw-check" data-correct-index="1" data-kp-anchor="demo.pre" data-article-slug="passive-voice">
        <p class="gw-check-prompt">Precheck</p>
        <div class="gw-check-options">
          <button type="button" class="gw-check-option" data-option-index="0" data-feedback="Sai pre">Pre A</button>
          <button type="button" class="gw-check-option" data-option-index="1" data-feedback="Đúng pre">Pre B</button>
        </div>
        <p class="gw-check-feedback" role="status" aria-live="polite"></p>
      </div>
    </section>
    <div class="gw-check-cluster" data-check-cluster="tu-kiem-tra">
      <div class="gw-check-cluster-items">
        <section class="gw-lab gw-lab--check" data-learning-block="check-1">
          <div class="gw-check" data-correct-index="0" data-kp-anchor="demo.k1" data-article-slug="passive-voice">
            <p class="gw-check-prompt">Câu 1</p>
            <div class="gw-check-options">
              <button type="button" class="gw-check-option" data-option-index="0" data-feedback="Chuẩn rồi.">Q1 A</button>
              <button type="button" class="gw-check-option" data-option-index="1" data-feedback="Nhầm thì.">Q1 B</button>
            </div>
            <p class="gw-check-feedback" role="status" aria-live="polite"></p>
          </div>
        </section>
        <section class="gw-lab gw-lab--check" data-learning-block="check-2">
          <div class="gw-check" data-correct-index="1" data-kp-anchor="demo.k2" data-article-slug="passive-voice">
            <p class="gw-check-prompt">Câu 2</p>
            <div class="gw-check-options">
              <button type="button" class="gw-check-option" data-option-index="0" data-feedback="Thiếu be.">Q2 A</button>
              <button type="button" class="gw-check-option" data-option-index="1" data-feedback="Đúng bị động.">Q2 B</button>
            </div>
            <p class="gw-check-feedback" role="status" aria-live="polite"></p>
          </div>
        </section>
      </div>
      <div class="gw-check-cluster-controls">
        <button type="button" class="gw-cluster-submit">Kiểm tra</button>
        <button type="button" class="gw-cluster-retry" hidden>Làm lại</button>
        <p class="gw-cluster-status" role="status" aria-live="polite"></p>
      </div>
    </div>
    <div class="gw-open-answer" data-open-answer="1">
      <button type="button" class="gw-open-answer-toggle" aria-expanded="false" aria-controls="pv-open-answer-1">Xem đáp án</button>
      <div id="pv-open-answer-1" class="gw-open-answer-body" hidden><p>Đáp án: The bridge was built in 1990.</p></div>
    </div>
  `;

  it('requires all questions in cluster, grades together, records batched KP evidence, supports Làm lại, and toggles Xem đáp án', async () => {
    const post = vi.fn(async () => ({ recorded: 2, skipped: 0 }));
    (window as any).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) },
    });
    (window as any).api = { getWith: vi.fn(), post };

    render(
      <div>
        <div id="article-body" dangerouslySetInnerHTML={{ __html: clusterHtml }} />
        <ArticleBehavior category="sentence-structures" slug="passive-voice" />
      </div>,
    );

    const kpCalls = () => post.mock.calls.filter(([url]: [string]) => url === '/api/kp/microcheck-answers');

    // 1. Standalone precheck still grades immediately on single click
    fireEvent.click(screen.getByRole('button', { name: 'Pre B' }));
    expect(document.querySelector('[data-learning-block="precheck-1"] .gw-check-feedback')?.textContent).toContain('Chính xác.');
    await vi.waitFor(() => expect(kpCalls()).toHaveLength(1));

    // 2. Selecting in cluster only highlights selection without grading or posting KP
    const q1A = screen.getByRole('button', { name: 'Q1 A' });
    fireEvent.click(q1A);
    expect(q1A.classList.contains('is-selected')).toBe(true);
    expect(q1A.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-learning-block="check-1"] .gw-check-feedback')?.textContent).toBe('');
    expect(kpCalls()).toHaveLength(1);

    // 3. Submitting with Câu 2 missing flags missing question and refuses to grade
    const submitBtn = screen.getByRole('button', { name: 'Kiểm tra' });
    fireEvent.click(submitBtn);
    expect(document.querySelector('.gw-cluster-status')?.textContent).toContain('Còn câu 2 chưa chọn đáp án');
    expect(document.querySelector('[data-learning-block="check-2"]')?.classList.contains('is-missing')).toBe(true);
    expect(kpCalls()).toHaveLength(1);

    // 4. Selecting wrong answer on Câu 2 and submitting grades both and posts batched KP evidence
    fireEvent.click(screen.getByRole('button', { name: 'Q2 A' }));
    expect(document.querySelector('[data-learning-block="check-2"]')?.classList.contains('is-missing')).toBe(false);
    fireEvent.click(submitBtn);

    expect(document.querySelector('.gw-cluster-status')?.textContent).toBe('Kết quả: 1/2 câu đúng.');
    expect(document.querySelector('[data-learning-block="check-1"] .gw-check-feedback')?.textContent).toContain('Chính xác.');
    expect(document.querySelector('[data-learning-block="check-2"] .gw-check-feedback')?.textContent).toContain('Chưa đúng.');
    expect(submitBtn.hidden).toBe(true);
    const retryBtn = screen.getByRole('button', { name: 'Làm lại' });
    expect(retryBtn.hidden).toBe(false);

    await vi.waitFor(() => expect(kpCalls()).toHaveLength(2));
    expect(kpCalls()[1]).toEqual(['/api/kp/microcheck-answers', {
      answers: [
        { kp: { type: 'grammar', slug: 'passive-voice', anchor: 'demo.k1' }, correct: true, context: { surface: 'grammar-wiki', block_id: 'check-1' } },
        { kp: { type: 'grammar', slug: 'passive-voice', anchor: 'demo.k2' }, correct: false, context: { surface: 'grammar-wiki', block_id: 'check-2' } },
      ],
    }]);

    // 5. Clicking Làm lại resets all checks and restores Kiểm tra button
    fireEvent.click(retryBtn);
    expect((q1A as HTMLButtonElement).disabled).toBe(false);
    expect(q1A.classList.contains('is-selected')).toBe(false);
    expect(q1A.classList.contains('is-correct')).toBe(false);
    expect(document.querySelector('[data-learning-block="check-1"] .gw-check-feedback')?.textContent).toBe('');
    expect(document.querySelector('.gw-cluster-status')?.textContent).toBe('');
    expect(retryBtn.hidden).toBe(true);
    expect(submitBtn.hidden).toBe(false);

    // 5b. Retrying and submitting again still displays updated score without recording a second mastery batch
    fireEvent.click(q1A);
    fireEvent.click(screen.getByRole('button', { name: 'Q2 B' }));
    fireEvent.click(submitBtn);
    expect(document.querySelector('.gw-cluster-status')?.textContent).toBe('Kết quả: 2/2 câu đúng.');
    expect(document.querySelector('[data-learning-block="check-2"] .gw-check-feedback')?.textContent).toContain('Chính xác.');
    expect(kpCalls()).toHaveLength(2);

    // 6. Open answer toggle reveals and hides answer
    const toggleBtn = screen.getByRole('button', { name: 'Xem đáp án' });
    const ansBody = document.getElementById('pv-open-answer-1')!;
    expect(ansBody.hidden).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggleBtn);
    expect(ansBody.hidden).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(toggleBtn.textContent).toBe('Ẩn đáp án');
    fireEvent.click(toggleBtn);
    expect(ansBody.hidden).toBe(true);
    expect(toggleBtn.textContent).toBe('Xem đáp án');
  });

  it('operates cluster checks and Xem đáp án independently across both compare columns', () => {
    const columnHtml = (prefix: string) => `
      <div class="gw-check-cluster" data-check-cluster="tu-kiem-tra">
        <div class="gw-check-cluster-items">
          <section class="gw-lab gw-lab--check" data-learning-block="${prefix}-check-1">
            <div class="gw-check" data-correct-index="0" data-kp-anchor="${prefix}.k1" data-article-slug="${prefix}">
              <p class="gw-check-prompt">${prefix} prompt</p>
              <div class="gw-check-options">
                <button type="button" class="gw-check-option" data-option-index="0" data-feedback="OK">${prefix} A</button>
                <button type="button" class="gw-check-option" data-option-index="1" data-feedback="No">${prefix} B</button>
              </div>
              <p class="gw-check-feedback" role="status" aria-live="polite"></p>
            </div>
          </section>
        </div>
        <div class="gw-check-cluster-controls">
          <button type="button" class="gw-cluster-submit">Kiểm tra</button>
          <button type="button" class="gw-cluster-retry" hidden>Làm lại</button>
          <p class="gw-cluster-status" role="status" aria-live="polite"></p>
        </div>
      </div>
      <div class="gw-open-answer" data-open-answer="1">
        <button type="button" class="gw-open-answer-toggle" aria-expanded="false" aria-controls="${prefix}-open-answer-1">Xem đáp án</button>
        <div id="${prefix}-open-answer-1" class="gw-open-answer-body" hidden><p>Đáp án ${prefix}</p></div>
      </div>
    `;

    render(
      <main id="compare-container">
        <section id="compare-left" dangerouslySetInnerHTML={{ __html: columnHtml('gerund') }} />
        <section id="compare-right" dangerouslySetInnerHTML={{ __html: columnHtml('infinitive') }} />
        <GrammarCheckBehavior scopeId="compare-container" scopeKey="gerund-vs-infinitive" />
      </main>,
    );

    const leftCol = document.getElementById('compare-left')!;
    const rightCol = document.getElementById('compare-right')!;

    fireEvent.click(leftCol.querySelector('.gw-open-answer-toggle')!);
    expect(document.getElementById('gerund-open-answer-1')!.hidden).toBe(false);
    expect(document.getElementById('infinitive-open-answer-1')!.hidden).toBe(true);

    fireEvent.click(rightCol.querySelector('.gw-open-answer-toggle')!);
    expect(document.getElementById('infinitive-open-answer-1')!.hidden).toBe(false);

    fireEvent.click(rightCol.querySelector('[data-option-index="0"]')!);
    fireEvent.click(rightCol.querySelector('.gw-cluster-submit')!);
    expect(rightCol.querySelector('.gw-cluster-status')?.textContent).toBe('Kết quả: 1/1 câu đúng.');
    expect(leftCol.querySelector('.gw-cluster-status')?.textContent).toBe('');
  });
});
