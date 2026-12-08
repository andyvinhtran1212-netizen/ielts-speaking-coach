import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningBrowseBehavior } from '@/app/(authed-listening)/listening/browse/listening-browse-behavior';
import { ListeningLandingBehavior } from '@/app/(authed-listening)/listening/listening-landing-behavior';

const auth = vi.hoisted(() => ({ status: 'signed-in' as const, user: { id: 'learner-s095' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  window.history.replaceState(null, '', '/listening');
  Object.assign(window, { api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn() } });
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

it('renders Kho bài nghe, Luyện nhanh, and Chép chính tả (/listening/browse?mode=dictation) in #section-library and distinguishes /listening/ielts vs /listening/browse', async () => {
  window.api.getWith = vi.fn(async () => ({
    content: 4,
    playable_content: 4,
    exercise_modes: { dictation: 2, gist: 1, true_false: 0, mcq: 1 },
    tests: { full: 2, mini: 1, drill: 5, practice: 3 },
    programmes: [],
  }));

  render(<ListeningLandingBehavior />);

  const ieltsCard = await screen.findByRole('link', { name: /IELTS Listening/ });
  expect(ieltsCard.getAttribute('href')).toBe('/listening/ielts');
  expect(ieltsCard.textContent).toContain('tách riêng với luyện tự do theo từng audio');

  const library = document.getElementById('section-library') as HTMLElement;
  expect(library).toBeTruthy();

  const browse = within(library).getByRole('link', { name: 'Kho bài nghe' });
  expect(browse.getAttribute('href')).toBe('/listening/browse');
  expect(browse.textContent).toContain('4 bài');

  const practice = within(library).getByRole('link', { name: 'Luyện nhanh' });
  expect(practice.getAttribute('href')).toBe('/listening/practice');
  expect(practice.textContent).toContain('3 bài');

  const dictation = within(library).getByRole('link', { name: 'Chép chính tả' });
  expect(dictation.getAttribute('href')).toBe('/listening/browse?mode=dictation');
});

it('pre-filters ListeningBrowseBehavior when opened with ?mode=dictation and allows switching back to all modes', async () => {
  window.history.replaceState(null, '', '/listening/browse?mode=dictation');
  window.api.getWith = vi.fn(async () => ({
    items: [
      { id: 'c-dict', title: 'Dictation Item', available_modes: ['dictation', 'mcq'] },
      { id: 'c-mcq', title: 'MCQ Only Item', available_modes: ['mcq'] },
    ],
    total: 2,
  }));

  render(<ListeningBrowseBehavior />);

  await screen.findByText('Dictation Item');
  expect(screen.queryByText('MCQ Only Item')).toBeNull();
  expect(screen.getByRole('link', { name: 'Chép chính tả' }).getAttribute('href')).toBe('/listening/dictation?content_id=c-dict');

  const modeSelect = document.getElementById('filter-mode') as HTMLSelectElement;
  expect(modeSelect.value).toBe('dictation');
  fireEvent.change(modeSelect, { target: { value: '' } });

  expect(await screen.findByText('MCQ Only Item')).toBeTruthy();
  expect(screen.getByText('Dictation Item')).toBeTruthy();
});
