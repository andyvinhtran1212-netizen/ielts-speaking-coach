import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningStandaloneDictation } from '@/app/(authed-listening)/listening/(standalone-exercises)/dictation/listening-standalone-dictation';
import { listeningAccentLabel } from '@/lib/listening-accent-labels';

const CONTENT_ID = '11111111-1111-4111-8111-111111111101';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(`content_id=${CONTENT_ID}`),
}));

beforeEach(() => {
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn() },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S069-DICTATION-ACCENT normalized accent labels on /listening/dictation', () => {
  it.each([
    ['us_general', 'US General'],
    ['uk_rp', 'UK RP'],
    ['au', 'Australian'],
    ['ca', 'Canadian'],
    ['other', 'Khác'],
    ['nz_raw', 'Khác'],
  ] as const)('maps accent_tag=%s to "%s" in metadata without exposing raw tokens', async (rawAccent, expectedLabel) => {
    const getWith = vi.fn(async () => ({
      content: {
        id: CONTENT_ID,
        title: `Accent ${rawAccent}`,
        audio_signed_url: 'https://audio.test/clip.mp3',
        audio_duration_seconds: 30,
        accent_tag: rawAccent,
        cefr_level: 'B2',
        ielts_section: 2,
        topic_tags: ['Travel'],
      },
      exercises: [{
        id: 'ex-dict',
        content_id: CONTENT_ID,
        exercise_type: 'dictation',
        segments: [{ idx: 0, start_sec: 1, end_sec: 4 }],
      }],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, postWith: vi.fn() } });

    render(<ListeningStandaloneDictation />);
    await screen.findByRole('heading', { name: new RegExp(`Accent ${rawAccent}`) });

    const meta = screen.getByLabelText('Thông tin bài nghe');
    expect(within(meta).getByText(expectedLabel)).toBeTruthy();
    if (rawAccent === 'uk_rp') expect(meta.textContent).not.toContain('uk rp');
    if (rawAccent === 'us_general') expect(meta.textContent).not.toContain('us general');
    if (rawAccent === 'other') expect(meta.textContent).not.toContain('other');
  });

  it('omits accent pill when accent_tag is empty or missing', async () => {
    expect(listeningAccentLabel('')).toBe('');
    expect(listeningAccentLabel(null)).toBe('');

    const getWith = vi.fn(async () => ({
      content: {
        id: CONTENT_ID,
        title: 'No accent',
        audio_signed_url: 'https://audio.test/clip.mp3',
        audio_duration_seconds: 30,
        cefr_level: 'B1',
        ielts_section: 1,
        topic_tags: ['Airport'],
      },
      exercises: [{
        id: 'ex-dict',
        content_id: CONTENT_ID,
        exercise_type: 'dictation',
        segments: [{ idx: 0, start_sec: 1, end_sec: 4 }],
      }],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, postWith: vi.fn() } });

    render(<ListeningStandaloneDictation />);
    await screen.findByRole('heading', { name: /No accent/ });

    const meta = screen.getByLabelText('Thông tin bài nghe');
    expect(within(meta).queryByText('Khác')).toBeNull();
    expect(within(meta).getByText('B1')).toBeTruthy();
  });
});
