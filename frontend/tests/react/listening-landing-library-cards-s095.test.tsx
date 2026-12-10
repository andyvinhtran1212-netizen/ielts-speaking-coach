import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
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
  expect(dictation.textContent).toContain('2 bài');
});

it('hides #section-library when playable_content is 0 and hides Chép chính tả when exercise_modes.dictation is 0', async () => {
  window.api.getWith = vi.fn(async () => ({
    content: 2,
    playable_content: 0,
    exercise_modes: { dictation: 2 },
    tests: { full: 0, mini: 0, drill: 0, practice: 2 },
    programmes: [],
  }));

  const { unmount } = render(<ListeningLandingBehavior />);
  await screen.findByRole('link', { name: /IELTS Listening/ });
  expect(document.getElementById('section-library')).toBeNull();
  unmount();

  window.api.getWith = vi.fn(async () => ({
    content: 4,
    playable_content: 4,
    exercise_modes: { dictation: 0, mcq: 4 },
    tests: { full: 0, mini: 0, drill: 0, practice: 2 },
    programmes: [],
  }));

  render(<ListeningLandingBehavior />);
  const library = (await screen.findByRole('link', { name: 'Kho bài nghe' })).closest('#section-library') as HTMLElement;
  expect(library).toBeTruthy();
  expect(within(library).getByRole('link', { name: 'Luyện nhanh' }).getAttribute('href')).toBe('/listening/practice');
  expect(within(library).queryByRole('link', { name: 'Chép chính tả' })).toBeNull();
});

it('hydrates /listening/browse?mode=dictation cleanly without SSR mismatch and pre-filters after mount', async () => {
  window.history.replaceState(null, '', '/listening/browse?mode=dictation');
  const ssrQueryHtml = renderToString(<ListeningBrowseBehavior />);
  window.history.replaceState(null, '', '/listening/browse');
  const ssrPlainHtml = renderToString(<ListeningBrowseBehavior />);
  expect(ssrQueryHtml).toBe(ssrPlainHtml);

  window.history.replaceState(null, '', '/listening/browse?mode=dictation');
  window.api.getWith = vi.fn(async () => ({
    items: [
      { id: 'c-dict', title: 'Dictation Item', available_modes: ['dictation', 'mcq'] },
      { id: 'c-mcq', title: 'MCQ Only Item', available_modes: ['mcq'] },
    ],
    total: 2,
  }));

  const container = document.createElement('div');
  container.innerHTML = ssrQueryHtml;
  document.body.appendChild(container);
  const recoverableErrors: unknown[] = [];
  const root = hydrateRoot(container, <ListeningBrowseBehavior />, {
    onRecoverableError: (error) => recoverableErrors.push(error),
  });

  try {
    await screen.findByText('Dictation Item');
    expect(recoverableErrors).toEqual([]);
    expect(screen.queryByText('MCQ Only Item')).toBeNull();
    expect(screen.getByText('1 bài nghe khớp dạng luyện')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Chép chính tả' }).getAttribute('href')).toBe('/listening/dictation?content_id=c-dict');

    const modeSelect = document.getElementById('filter-mode') as HTMLSelectElement;
    expect(modeSelect.value).toBe('dictation');
    fireEvent.change(modeSelect, { target: { value: '' } });

    expect(await screen.findByText('MCQ Only Item')).toBeTruthy();
    expect(screen.getByText('Dictation Item')).toBeTruthy();
    expect(screen.getByText('2 bài nghe phù hợp')).toBeTruthy();
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it('does not render #state-empty alongside pagination when filtered page 1 has 0 matching items but more pages exist', async () => {
  window.history.replaceState(null, '', '/listening/browse?mode=dictation');
  window.api.getWith = vi.fn(async () => ({
    items: [{ id: 'c-mcq', title: 'MCQ Only Item', available_modes: ['mcq'] }],
    total: 3,
  }));

  render(<ListeningBrowseBehavior />);

  await screen.findByRole('button', { name: 'Xem thêm (1/3)' });
  expect(document.getElementById('state-empty')).toBeNull();
  expect(screen.getByText(/Bấm Xem thêm bên dưới để tải tiếp/)).toBeTruthy();
});
