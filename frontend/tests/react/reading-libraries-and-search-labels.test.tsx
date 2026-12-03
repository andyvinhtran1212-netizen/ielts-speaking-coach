// D-017: renders the four Next Reading library shells and Grammar search page
// cleanly, replacing source-reading regexes in reading-libraries-redesign and
// grammar-search-next-behavior.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

import { ReadingVocabShell } from '@/app/(authed-reading)/reading/vocab/page-shell';
import { ReadingSkillShell } from '@/app/(authed-reading)/reading/skill/page-shell';
import { ReadingTestShell } from '@/app/(authed-reading)/reading/test/page-shell';
import { ReadingMiniTestShell } from '@/app/(authed-reading)/reading/mini-test/page-shell';
import { GrammarSearchBody } from '@/app/(public-content)/grammar/search/grammar-search-view';

afterEach(() => {
  cleanup();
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
});
