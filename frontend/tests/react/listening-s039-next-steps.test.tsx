import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningStandaloneWorkspace } from '@/app/(authed-listening)/listening/(standalone-exercises)/_components/listening-standalone-workspace';

const CONTENT_ID = '22222222-2222-4222-8222-222222222202';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(`content_id=${CONTENT_ID}`),
}));

vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));

function exercisePayload(mode: 'mcq' | 'true_false' | 'gist') {
  if (mode === 'mcq') {
    return {
      exercises: [{
        id: 'ex-mcq',
        content_id: CONTENT_ID,
        exercise_type: 'mcq',
        payload: {
          questions: [{ idx: 0, stem: 'Why did he arrive late?', options: ['Train', 'Rain', 'Traffic', 'Bus'] }],
        },
      }],
    };
  }
  if (mode === 'true_false') {
    return {
      exercises: [{
        id: 'ex-tf',
        content_id: CONTENT_ID,
        exercise_type: 'true_false',
        payload: {
          statements: [{ idx: 0, text: 'The museum opens at 9.' }],
        },
      }],
    };
  }
  return {
    exercises: [{
      id: 'ex-gist',
      content_id: CONTENT_ID,
      exercise_type: 'gist',
      payload: { prompt_text: 'Summarise the announcement.' },
    }],
  };
}

function submitPayload(mode: 'mcq' | 'true_false' | 'gist') {
  if (mode === 'gist') {
    return {
      mode: 'gist',
      exercise_id: 'ex-gist',
      attempt_id: 'att-gist',
      is_first_attempt: true,
      score: 80,
      is_correct: true,
      feedback: 'Good summary.',
      keyword_matches: ['museum'],
      ai_used: true,
    };
  }
  return {
    mode,
    exercise_id: mode === 'mcq' ? 'ex-mcq' : 'ex-tf',
    attempt_id: `att-${mode}`,
    is_first_attempt: true,
    score: 1,
    correct: 1,
    total: 1,
    is_correct: true,
    details: [
      mode === 'mcq'
        ? { idx: 0, is_correct: true, actual_idx: 0 }
        : { idx: 0, is_correct: true, actual: 'T' },
    ],
  };
}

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

it.each(['mcq', 'true_false', 'gist'] as const)(
  'ListeningStandaloneWorkspace (%s) exposes "Chọn bài khác" -> /listening/browse after grading and clears it on retry (K-D52-S039)',
  async (mode) => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/listening/content/')) {
        return {
          id: CONTENT_ID,
          title: 'Campus tour',
          audio_signed_url: 'https://audio.test/tour.mp3',
          audio_duration_seconds: 35,
        };
      }
      if (path.startsWith('/api/listening/exercises?')) {
        return exercisePayload(mode);
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const postWith = vi.fn(async () => submitPayload(mode));
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { getWith, postWith },
    });

    render(<ListeningStandaloneWorkspace mode={mode} />);
    await screen.findByRole('heading', { name: /Campus tour/ });

    expect(screen.queryByRole('link', { name: 'Chọn bài khác' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();

    if (mode === 'gist') {
      fireEvent.change(screen.getByLabelText('Câu trả lời của bạn'), {
        target: { value: 'The campus tour starts at the museum at 9.' },
      });
    } else if (mode === 'mcq') {
      fireEvent.click(screen.getByRole('radio', { name: /Train/ }));
    } else {
      fireEvent.click(screen.getByRole('radio', { name: 'Đúng (T)' }));
    }

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

    const nextLink = await screen.findByRole('link', { name: 'Chọn bài khác' });
    expect(nextLink.getAttribute('href')).toBe('/listening/browse');
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(screen.queryByRole('link', { name: 'Chọn bài khác' })).toBeNull();
  },
);

it('ListeningStandaloneWorkspace (gist) renders Vietnamese keyword-matching label when ai_used is false (K-D52-S069)', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path.startsWith('/api/listening/content/')) {
      return {
        id: CONTENT_ID,
        title: 'Campus tour',
        audio_signed_url: 'https://audio.test/tour.mp3',
        audio_duration_seconds: 35,
      };
    }
    if (path.startsWith('/api/listening/exercises?')) return exercisePayload('gist');
    throw new Error(`Unexpected GET ${path}`);
  });
  const postWith = vi.fn(async () => ({ ...submitPayload('gist'), ai_used: false }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, postWith } });

  render(<ListeningStandaloneWorkspace mode="gist" />);
  await screen.findByRole('heading', { name: /Campus tour/ });
  fireEvent.change(screen.getByLabelText('Câu trả lời của bạn'), {
    target: { value: 'The campus tour starts at the museum at 9.' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

  expect(await screen.findByText('80 / 100 · chấm theo từ khoá')).toBeTruthy();
  expect(document.body.textContent).not.toContain('keyword fallback');
});
