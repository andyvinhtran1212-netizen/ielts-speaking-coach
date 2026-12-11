import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { GrammarExercisesBehavior } from '@/app/(public-content)/grammar/exercises/grammar-exercises-behavior';

afterEach(() => {
  cleanup();
  delete (window as any).api;
  delete (window as any).getSupabase;
});

describe('GrammarExercisesBehavior copy (GW-EXERCISES-COPY-1)', () => {
  it('omits internal bank/canonical copy, formats IELTS category label, and labels grammar points clearly', async () => {
    (window as any).api = {
      getWith: vi.fn(async (url: string) => {
        if (url === '/api/grammar/exercises') {
          return {
            banks: [
              {
                id: 'bank-1',
                code: 'G-01',
                slug: 'pronunciation-grammar-link',
                title: 'Pronunciation and Grammar Link',
                category: 'ielts-grammar-lab',
                level: 'intermediate',
                words_count: 14,
                summary: 'Luyện điểm ngữ pháp trọng tâm.',
              },
            ],
          };
        }
        return { items: [] };
      }),
    };

    render(<GrammarExercisesBehavior />);

    expect(await screen.findByText('Pronunciation and Grammar Link')).toBeTruthy();
    expect(document.body.textContent).toContain('1 bài luyện phù hợp.');
    expect(document.body.textContent).not.toMatch(/\bbank\b|canonical/i);
    expect(screen.getByText(/IELTS grammar lab · Trung cấp · 14 điểm ngữ pháp/)).toBeTruthy();
    expect(screen.getByRole('option', { name: 'IELTS grammar lab' })).toBeTruthy();
  });
});
