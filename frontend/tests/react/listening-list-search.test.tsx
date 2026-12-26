// LIST-SEARCH-WORDS-1 (item 890): the two Listening lists that filter in the page.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: any) => <main>{children}</main>,
  useLearnerMe: () => ({ status: 'loading' }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ListeningBrowseV2 } from '@/components/learner/practice-list/listening-browse-v2';
import { ListeningPracticeV2 } from '@/components/learner/practice-list/listening-practice-v2';

let replies: Record<string, unknown>;

beforeEach(() => {
  replies = {};
  const read = vi.fn(async (path: string) => {
    const reply = replies[path.split('?')[0]];
    if (!reply) throw new Error(path);
    return reply;
  });
  (window as any).api = { get: read, getWith: read };
});
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); });

const clip = (id: string, title: string, mode: string, description = '') => ({
  id, title, description, available_modes: [mode], audio_duration_seconds: 120,
});
const show = (List: typeof ListeningBrowseV2, url: string) => {
  window.history.replaceState(null, '', url);
  render(<List accountId="learner-1" />);
};

it('Kho bài nghe: words in any order; a number is read in the title only; the exercise kind filters last', async () => {
  replies['/api/listening/content'] = { total: 2, items: [
    clip('a', 'City Library 3 tour', 'dictation'), clip('b', 'Tour of the city library', 'gist', 'Section 3'),
  ] };
  show(ListeningBrowseV2, '/listening/browse?q=tour+library+3');
  await waitFor(() => expect(screen.getByText('1 bài khớp')).toBeTruthy());
  expect(screen.getByText('City Library 3 tour')).toBeTruthy();
  cleanup();
  show(ListeningBrowseV2, '/listening/browse?q=city+library+3&mode=gist');
  expect(await screen.findByText('Không có bài nghe nào khớp bộ lọc.')).toBeTruthy();
});

it('Luyện nhanh: words in any order, and the trap filters last', async () => {
  replies['/api/listening/overview'] = { practice_groups: { trap: 2 } };
  replies['/api/listening/tests'] = { total: 2, items: [
    { id: 'a', test_id: 'P1', title: 'Hotel booking', trap: 'Spelling' },
    { id: 'b', test_id: 'P2', title: 'Booking a hotel', trap: 'Numbers' },
    { id: 'c', test_id: 'P3', title: 'Museum map', trap: 'Numbers' },
  ] };
  show(ListeningPracticeV2, '/listening/practice?group=trap&q=booking+hotel');
  await waitFor(() => expect(screen.getByText('2 bài khớp')).toBeTruthy());
  cleanup();
  // The whole phrase is in the Spelling exercise only, so Numbers has no match.
  show(ListeningPracticeV2, '/listening/practice?group=trap&q=hotel+booking&trap=Numbers');
  await waitFor(() => expect(screen.getByText('0 bài khớp')).toBeTruthy());
});
