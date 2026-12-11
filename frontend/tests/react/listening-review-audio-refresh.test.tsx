import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import fixture from '../fixtures/listening-review-group-and-editorial.json';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'review-owner' } }),
}));

let getWith: ReturnType<typeof vi.fn>;

beforeEach(() => {
  getWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
  });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

function buildPayload(overrides: Record<string, unknown> = {}) {
  const raw = structuredClone(fixture.group_review) as any;
  raw.audio_url = 'https://cdn.example/signed-review.mp3';
  raw.review = [raw.review[0]];
  raw.max_score = 1;
  return Object.assign(raw, overrides);
}

it('passes learner attempt review endpoint as refetch-url on <audio-player>', async () => {
  const attemptId = 'attempt-92-audio-refresh';
  window.history.replaceState(null, '', `/listening/review?attempt_id=${attemptId}`);
  const learnerUrl = `/api/listening/tests/attempts/${attemptId}/review`;
  getWith.mockResolvedValue(buildPayload({ attempt_id: attemptId }));

  const view = render(<ListeningReviewWorkspace />);
  await screen.findByRole('navigation', { name: 'Phát lại + chọn câu' });

  expect(getWith).toHaveBeenCalledWith(learnerUrl, undefined, expect.objectContaining({ noRedirect: true }));
  const player = view.container.querySelector('audio-player');
  expect(player?.getAttribute('refetch-url')).toBe(learnerUrl);
});

it('passes admin preview endpoint as refetch-url on <audio-player>', async () => {
  const adminTestId = '1d1a52a8-5f4e-5c3a-9a43-6d2c4d0b0c21';
  window.history.replaceState(null, '', `/listening/review?admin_test_id=${adminTestId}`);
  const previewUrl = `/admin/listening/tests/${adminTestId}/preview`;
  getWith.mockResolvedValue(buildPayload({ attempt_id: null }));

  const view = render(<ListeningReviewWorkspace />);
  await screen.findByRole('navigation', { name: 'Phát lại + chọn câu' });

  expect(getWith).toHaveBeenCalledWith(previewUrl, undefined, expect.objectContaining({ noRedirect: true }));
  const player = view.container.querySelector('audio-player');
  expect(player?.getAttribute('refetch-url')).toBe(previewUrl);
});
