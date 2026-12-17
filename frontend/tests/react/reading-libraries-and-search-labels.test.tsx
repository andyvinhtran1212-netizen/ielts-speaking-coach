// D-017: renders the four Next Reading library shells and Grammar search page
// cleanly, replacing source-reading regexes in reading-libraries-redesign and
// grammar-search-next-behavior.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

const getSearchMock = vi.fn();
vi.mock('@/lib/grammar-api', () => ({
  getSearch: (...args: unknown[]) => getSearchMock(...args),
}));

import { ReadingVocabShell } from '@/app/(authed-reading)/reading/vocab/page-shell';
import { ReadingSkillShell } from '@/app/(authed-reading)/reading/skill/page-shell';
import { ReadingTestShell } from '@/app/(authed-reading)/reading/test/page-shell';
import { ReadingMiniTestShell } from '@/app/(authed-reading)/reading/mini-test/page-shell';
import { SearchResults } from '@/app/(public-content)/grammar/search/page';
import { GrammarSearchBody } from '@/app/(public-content)/grammar/search/grammar-search-view';

afterEach(() => {
  cleanup();
  getSearchMock.mockReset();
});

describe('D-017 rendered Reading library navigation labels', () => {
  const cases = [
    { name: 'vocab', label: 'Đọc theo từ vựng', renderShell: () => <ReadingVocabShell><p>Body</p></ReadingVocabShell> },
    { name: 'skill', label: 'Luyện theo dạng', renderShell: () => <ReadingSkillShell><p>Body</p></ReadingSkillShell> },
    { name: 'test', label: 'Đề đầy đủ', renderShell: () => <ReadingTestShell><p>Body</p></ReadingTestShell> },
    { name: 'mini-test', label: 'Đề ngắn', renderShell: () => <ReadingMiniTestShell><p>Body</p></ReadingMiniTestShell> },
  ];

  it.each(cases)('$name renders all four Vietnamese library tabs and marks "$label" active', ({ label, renderShell }) => {
    render(renderShell());
    const nav = screen.getByRole('navigation', { name: 'Reading libraries' });
    for (const expected of ['Đọc theo từ vựng', 'Luyện theo dạng', 'Đề đầy đủ', 'Đề ngắn']) {
      expect(within(nav).getByText(expected)).toBeTruthy();
    }
    const active = within(nav).getByText(label);
    expect(active.getAttribute('aria-current')).toBe('page');
    expect(active.className).toContain('is-active');
  });
});

describe('D-017 rendered Grammar search "khoá" wording', () => {
  it('renders "Nhập từ khoá để tìm kiếm." when query is empty and "Thử từ khoá khác:" on empty search results', () => {
    render(
      <GrammarSearchBody
        title="Tìm kiếm Grammar"
        raw=""
        query=""
        level=""
        use=""
        countText=""
        articles={[]}
      />,
    );
    expect(screen.getByText('Nhập từ khoá để tìm kiếm.')).toBeTruthy();
    expect(screen.getByLabelText('Từ khoá')).toBeTruthy();
    expect(document.body.textContent).not.toContain('từ khóa');

    cleanup();
    render(
      <GrammarSearchBody
        title='Kết quả cho "nonexistent"'
        raw="nonexistent"
        query="nonexistent"
        level=""
        use=""
        countText=""
        articles={[]}
      />,
    );
    expect(screen.getByText(/Thử từ khoá khác:/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('từ khóa');
  });

  it('renders canonical GET search form with q, level, use inputs and clear-filter link', () => {
    render(
      <GrammarSearchBody
        title='Kết quả cho "tenses"'
        raw="tenses"
        query="tenses"
        level="intermediate"
        use="writing"
        countText="1 kết quả"
        articles={[]}
      />,
    );
    const form = screen.getByRole('search', { name: 'Tìm và lọc bài Grammar' });
    expect(form.getAttribute('method')).toBe('get');
    expect(form.getAttribute('action')).toBe('/grammar/search');
    const qInput = within(form).getByLabelText('Từ khoá') as HTMLInputElement;
    const levelSelect = within(form).getByLabelText('Trình độ') as HTMLSelectElement;
    const useSelect = within(form).getByLabelText('Mục tiêu') as HTMLSelectElement;
    expect(qInput.name).toBe('q');
    expect(qInput.value).toBe('tenses');
    expect(levelSelect.name).toBe('level');
    expect(levelSelect.value).toBe('intermediate');
    expect(useSelect.name).toBe('use');
    expect(useSelect.value).toBe('writing');
    const clearLink = within(form).getByRole('link', { name: 'Xóa bộ lọc' });
    expect(clearLink.getAttribute('href')).toBe('/grammar/search?q=tenses');
  });

  it('SearchResults resolves searchParams, filters mocked getSearch results by level and use, and skips getSearch on empty query', async () => {
    render(await SearchResults({ searchParams: Promise.resolve({}) }));
    expect(getSearchMock).not.toHaveBeenCalled();
    expect(screen.getByText('Nhập từ khoá để tìm kiếm.')).toBeTruthy();

    cleanup();
    getSearchMock.mockResolvedValueOnce([
      {
        slug: 'present-perfect',
        category: 'tenses',
        title: 'Present Perfect',
        level: 'intermediate',
        writing_relevance: 'high',
        speaking_relevance: 'medium',
        reading_time: 5,
        summary: 'Links past to present.',
      },
      {
        slug: 'past-simple',
        category: 'tenses',
        title: 'Past Simple',
        level: 'beginner',
        writing_relevance: 'high',
        reading_time: 4,
      },
      {
        slug: 'hedging-spoken',
        category: 'spoken-style',
        title: 'Hedging Spoken',
        level: 'intermediate',
        writing_relevance: 'low',
        speaking_relevance: 'high',
        reading_time: 3,
      },
    ]);

    render(
      await SearchResults({
        searchParams: Promise.resolve({ q: '  tenses  ', level: 'intermediate', use: 'writing' }),
      }),
    );

    expect(getSearchMock).toHaveBeenCalledWith('tenses');
    expect(screen.getByText('1 kết quả')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Present Perfect' })).toBeTruthy();
    expect(screen.queryByText('Past Simple')).toBeNull();
    expect(screen.queryByText('Hedging Spoken')).toBeNull();

    const form = screen.getByRole('search', { name: 'Tìm và lọc bài Grammar' });
    expect((within(form).getByLabelText('Từ khoá') as HTMLInputElement).value).toBe('  tenses  ');
    expect((within(form).getByLabelText('Trình độ') as HTMLSelectElement).value).toBe('intermediate');
    expect((within(form).getByLabelText('Mục tiêu') as HTMLSelectElement).value).toBe('writing');
    expect(within(form).getByRole('link', { name: 'Xóa bộ lọc' }).getAttribute('href')).toBe('/grammar/search?q=tenses');
  });
});
