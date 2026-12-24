import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSearch = vi.hoisted(() => vi.fn());
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/grammar-api', () => ({ getSearch }));

import { GrammarExercisesBehavior } from '@/app/(public-content)/grammar/exercises/grammar-exercises-behavior';
import { SearchResults } from '@/app/(public-content)/grammar/search/page';

const LIST = '/api/grammar/exercises';
const MASTERY = '/api/me/kp-mastery?kp_type=grammar';
const FAILED = /Chưa tải được mức nắm từng bài/;
const BANKS = [
  { id: '1', slug: 'articles', title: 'Articles', category: 'nouns', level: 'beginner' },
  { id: '2', slug: 'compound-sentence', title: 'Compound sentence', category: 'sentences', level: 'beginner-intermediate' },
  { id: '3', slug: 'inversion', title: 'Inversion', category: 'sentences', level: 'advanced' },
];
const titles = () => screen.queryAllByRole('heading', { level: 2 }).map((h) => h.querySelector('a')?.textContent);
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

let list: ReturnType<typeof vi.fn>;
let mastery: ReturnType<typeof vi.fn>;
let getSession: ReturnType<typeof vi.fn>;

beforeEach(() => {
  list = vi.fn(async () => ({ banks: BANKS }));
  mastery = vi.fn(async () => ({ items: [{ ref_slug: 'articles', status: 'weak' }] }));
  getSession = vi.fn(async () => ({ data: { session: { access_token: 't' } }, error: null }));
  (window as any).api = { getWith: vi.fn((url: string, _headers: unknown, opts: unknown) => (url === LIST ? list(opts) : mastery(url, opts))) };
  (window as any).getSupabase = () => ({ auth: { getSession } });
});
afterEach(() => {
  cleanup();
  delete (window as any).api;
  delete (window as any).getSupabase;
});

describe('/grammar/exercises keeps the list when only the mastery tags fail', () => {
  it('shows the full list and loads just the tags again on "Thử lại"', async () => {
    mastery.mockRejectedValueOnce(httpError(500));
    render(<GrammarExercisesBehavior />);

    await screen.findByText(FAILED);
    expect(titles()).toEqual(['Articles', 'Compound sentence', 'Inversion']);
    fireEvent.change(screen.getByLabelText('Tìm bài luyện'), { target: { value: 'art' } });

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Cần luyện');
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(titles()).toEqual(['Articles']);
    expect(list).toHaveBeenCalledTimes(1);
    expect(mastery).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403])('stays quiet on %i, as for a guest, and never redirects', async (status) => {
    mastery.mockRejectedValue(httpError(status));
    render(<GrammarExercisesBehavior />);

    await screen.findByText('Articles');
    await waitFor(() => expect(mastery).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(mastery).toHaveBeenCalledWith(MASTERY, expect.objectContaining({ noRedirect: true }));
    expect(titles()).toHaveLength(3);
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });

  it('keeps the list when the session itself cannot be read', async () => {
    getSession.mockRejectedValue(new Error('storage'));
    render(<GrammarExercisesBehavior />);

    await screen.findByText(FAILED);
    expect(titles()).toHaveLength(3);
    expect(mastery).not.toHaveBeenCalled();
  });

  it('asks nothing about mastery for a guest', async () => {
    getSession.mockResolvedValue({ data: { session: null }, error: null });
    render(<GrammarExercisesBehavior />);

    await screen.findByText('Articles');
    await waitFor(() => expect(getSession).toHaveBeenCalled());
    expect(mastery).not.toHaveBeenCalled();
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it('offers "Thử lại" when the list fails, and it loads', async () => {
    list.mockRejectedValueOnce(httpError(500));
    render(<GrammarExercisesBehavior />);

    await screen.findByText('Không tải được bài tập.');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Articles');
    expect(screen.queryByText('Không tải được bài tập.')).toBeNull();
    expect(screen.getByText('Cần luyện')).toBeTruthy();
  });
});

describe('the level filter finds joined levels', () => {
  const byLevel = {
    beginner: ['Articles', 'Compound sentence'],
    intermediate: ['Compound sentence'],
    advanced: ['Inversion'],
  };

  it('on /grammar/exercises', async () => {
    render(<GrammarExercisesBehavior />);
    await screen.findByText('Articles');
    for (const [level, expected] of Object.entries(byLevel)) {
      fireEvent.change(screen.getByLabelText('Trình độ'), { target: { value: level } });
      expect(titles()).toEqual(expected);
    }
  });

  it('on /grammar/search', async () => {
    getSearch.mockResolvedValue(BANKS);
    for (const [level, expected] of Object.entries(byLevel)) {
      render(await SearchResults({ searchParams: Promise.resolve({ q: 'sentence', level }) }));
      expect(titles()).toEqual(expected);
      cleanup();
    }
  });
});
