import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { id: 'learner-reading-d216', email: 'learner@example.test' },
  params: new URLSearchParams(),
}));

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => mocks.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: mocks.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import { ReadingSkillBehavior } from '@/app/(authed-reading)/reading/skill/reading-skill-behavior';
import { ReadingVocabBehavior } from '@/app/(authed-reading)/reading/vocab/reading-vocab-behavior';

const VOCAB_PASSAGES = [
  {
    id: 'p-1',
    slug: 'social-mobility-passage',
    title: 'Social Mobility Passage',
    excerpt: 'Cities reshape upward mobility.',
    difficulty_level: 'intermediate',
    topic_tags: ['social-sciences', 'urban_planning'],
    word_count: 650,
    estimated_minutes: 8,
  },
  {
    id: 'p-2',
    slug: 'ielts-prep-passage',
    title: 'Exam Strategy Passage',
    excerpt: 'Skimming saves time.',
    difficulty_level: 'foundation',
    topic_tags: ['ielts-tips'],
    word_count: 500,
    estimated_minutes: 6,
  },
];

beforeEach(() => {
  mocks.params = new URLSearchParams();
  window.history.replaceState(null, '', '/reading/vocab');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('D-216 READING-TOPIC-LABEL-1 rendered topic labels', () => {
  it('renders readable labels on /reading/vocab options and pills while keeping option value & filter query as slug', async () => {
    const getWith = vi.fn(async (url: string) => {
      const qs = url.split('?')[1] || '';
      const activeTag = new URLSearchParams(qs).get('tag');
      const items = activeTag
        ? VOCAB_PASSAGES.filter((item) => item.topic_tags.includes(activeTag))
        : VOCAB_PASSAGES;
      return { items, total: items.length };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { rerender } = render(<ReadingVocabBehavior />);
    await screen.findByText('Social Mobility Passage');

    const select = screen.getByLabelText('Chủ đề') as HTMLSelectElement;
    const socialOption = within(select).getByRole('option', { name: 'Social sciences' }) as HTMLOptionElement;
    const urbanOption = within(select).getByRole('option', { name: 'Urban planning' }) as HTMLOptionElement;
    const ieltsOption = within(select).getByRole('option', { name: 'IELTS tips' }) as HTMLOptionElement;
    expect(socialOption.value).toBe('social-sciences');
    expect(urbanOption.value).toBe('urban_planning');
    expect(ieltsOption.value).toBe('ielts-tips');

    const firstCard = screen.getByRole('link', { name: 'Đọc bài Social Mobility Passage' });
    expect(within(firstCard).getByText('Social sciences')).toBeTruthy();
    expect(within(firstCard).getByText('Urban planning')).toBeTruthy();
    expect(within(firstCard).queryByText('social-sciences')).toBeNull();
    expect(within(firstCard).queryByText('urban_planning')).toBeNull();

    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    fireEvent.change(select, { target: { value: 'social-sciences' } });
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '/reading/vocab?tag=social-sciences');

    mocks.params = new URLSearchParams('tag=social-sciences');
    rerender(<ReadingVocabBehavior />);

    await screen.findByText('1 bài đọc phù hợp');
    expect(screen.getByText('Social Mobility Passage')).toBeTruthy();
    expect(screen.queryByText('Exam Strategy Passage')).toBeNull();
    expect(getWith.mock.calls.some(([url]) => String(url).includes('tag=social-sciences'))).toBe(true);
  });

  it('renders readable topic pills on /reading/skill cards', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async () => ({
          items: [
            {
              id: 'sk-1',
              slug: 'skimming-ielts-tips',
              title: 'Skimming Strategy',
              excerpt: 'Scan headings first.',
              difficulty_level: 'intermediate',
              skill_focus: 'skimming',
              topic_tags: ['ielts-tips'],
              word_count: 420,
              estimated_minutes: 5,
            },
          ],
          total: 1,
        })),
      },
    });

    render(<ReadingSkillBehavior />);
    const card = await screen.findByRole('link', { name: /Luyện bài Skimming Strategy/ });
    expect(within(card).getByText('IELTS tips')).toBeTruthy();
    expect(within(card).queryByText('ielts-tips')).toBeNull();
  });

  it('renders readable topic pills in ReadingDetail header without leaking slugs', async () => {
    Object.defineProperty(window, 'renderMarkdown', {
      configurable: true,
      value: (text: string) => `<p>${text}</p>`,
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async () => ({
          id: 'p-1',
          slug: 'social-mobility-passage',
          title: 'Social Mobility Passage',
          body_markdown: 'Paragraph one text.',
          topic_tags: ['social-sciences', 'urban_planning', 'ielts-tips'],
          difficulty_level: 'intermediate',
          word_count: 650,
          estimated_minutes: 8,
          questions: [],
        })),
      },
    });

    render(<ReadingDetail library="vocab" slug="social-mobility-passage" />);
    const topics = await screen.findByLabelText('Chủ đề bài luyện');
    expect(within(topics).getByText('Social sciences')).toBeTruthy();
    expect(within(topics).getByText('Urban planning')).toBeTruthy();
    expect(within(topics).getByText('IELTS tips')).toBeTruthy();
    expect(within(topics).queryByText('social-sciences')).toBeNull();
    expect(within(topics).queryByText('urban_planning')).toBeNull();
    expect(within(topics).queryByText('ielts-tips')).toBeNull();
  });
});
