import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningStandaloneWorkspace } from '@/app/(authed-listening)/listening/(standalone-exercises)/_components/listening-standalone-workspace';
import { ListeningStandaloneDictation } from '@/app/(authed-listening)/listening/(standalone-exercises)/dictation/listening-standalone-dictation';

const CONTENT_ID = '11111111-1111-4111-8111-111111111101';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(`content_id=${CONTENT_ID}`),
}));

let attachCardFlag: ReturnType<typeof vi.fn>;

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

beforeEach(() => {
  attachCardFlag = vi.fn();
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each(['mcq', 'true_false', 'gist'] as const)(
  'ListeningStandaloneWorkspace (%s) mounts AverFeedback.attachCardFlag with contentId',
  async (mode) => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/listening/content/')) {
        return {
          id: CONTENT_ID,
          title: 'Station announcement',
          audio_signed_url: 'https://audio.test/station.mp3',
          audio_duration_seconds: 42,
        };
      }
      if (path.startsWith('/api/listening/exercises?')) {
        return exercisePayload(mode);
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { getWith, postWith: vi.fn() },
    });

    const view = render(<ListeningStandaloneWorkspace mode={mode} />);
    await screen.findByRole('heading', { name: /Station announcement/ });

    await waitFor(() => expect(attachCardFlag).toHaveBeenCalledTimes(1));
    const call = attachCardFlag.mock.calls[0][0];
    expect(call.skill).toBe('listening');
    expect(call.contentId).toBe(CONTENT_ID);
    expect(call.label).toBe('Báo lỗi bài này');
    expect(call.card).toBe(view.container.querySelector('header.lse-header'));
    expect(call.top).toBe(call.card);
  },
);

it('ListeningStandaloneDictation mounts AverFeedback.attachCardFlag with contentId', async () => {
  const getWith = vi.fn(async (path: string) => {
    if (path === `/api/listening/dictation/${CONTENT_ID}/boot`) {
      return {
        content: {
          id: CONTENT_ID,
          title: 'Airport dictation',
          audio_signed_url: 'https://audio.test/airport.mp3',
          audio_duration_seconds: 35,
        },
        exercises: [{
          id: 'ex-dict',
          content_id: CONTENT_ID,
          exercise_type: 'dictation',
          segments: [{ idx: 0, start_sec: 1, end_sec: 4 }],
        }],
      };
    }
    throw new Error(`Unexpected GET ${path}`);
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { getWith, postWith: vi.fn() },
  });

  const view = render(<ListeningStandaloneDictation />);
  await screen.findByRole('heading', { name: /Airport dictation/ });

  await waitFor(() => expect(attachCardFlag).toHaveBeenCalledTimes(1));
  const call = attachCardFlag.mock.calls[0][0];
  expect(call.skill).toBe('listening');
  expect(call.contentId).toBe(CONTENT_ID);
  expect(call.label).toBe('Báo lỗi bài này');
  expect(call.card).toBe(view.container.querySelector('header.lse-header'));
  expect(call.top).toBe(call.card);
  expect(screen.getByText('Lần đầu tính điểm chính thức · lượt làm thêm không thay điểm đã lưu.')).toBeTruthy();
  expect(document.body.textContent).not.toContain('Chấm cũ v1');
});
