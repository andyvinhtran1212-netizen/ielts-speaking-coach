import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdvancedVocabularyLesson } from '@/app/(authed-advanced-vocab)/course/vocabulary/advanced-vocabulary-lesson';

const authState = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-s049-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/vocabulary-audio-button', () => ({ VocabularyAudioButton: () => null }));

function lessonPayload() {
  return {
    bank: { id: 'bank-adv-1' },
    assignment: { item_id: 'item-adv-1', accepting: true },
    progress: {
      completed_stages: ['vocabulary', 'practice_1', 'practice_2', 'reading', 'controlled_rewrite', 'listening'],
      sections: [],
      controlled_rewrite_submission: null,
    },
    lesson: {
      lesson_id: 'ADV-T01',
      title: 'Urban Sustainability',
      vocabulary: [],
      practice: { practice_1: [], practice_2: [] },
      activities: {
        reading: { title: 'Reading', passages: [], questions: [] },
        controlled_rewrite: { content: { prompts: [] } },
        listening: { title: 'Listening', audio_url: '', questions: [] },
        writing: {
          content: {
            tasks: {
              task_1: {
                title: 'Task 1 Urban Chart',
                prompt: [{ type: 'paragraph', text: 'Summarise the chart.' }],
                prompt_analysis: [],
                outline: [],
                model_answers: [],
              },
              task_2: {
                title: 'Task 2 Transit',
                prompt: [{ type: 'paragraph', text: 'Discuss public transit.' }],
                prompt_analysis: [],
                idea_sections: [],
                outline: [],
                model_answers: [],
              },
            },
            idea_map: [],
          },
        },
        speaking: {
          content: {
            blocks: [{ type: 'paragraph', text: 'Part 2 Describe an eco-friendly city.' }],
          },
        },
      },
    },
  };
}

beforeEach(() => {
  authState.status = 'signed-in';
  window.history.replaceState(null, '', '/course/vocabulary?bank=bank-adv-1&item=item-adv-1');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => lessonPayload()),
      post: vi.fn(async () => ({})),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S049: /course/vocabulary Writing Insight & Speaking Lab action links', () => {
  it('links Writing Insight to /writing/dashboard, advances to Speaking Lab, and links Speaking Lab to /speaking and /course/assigned', async () => {
    render(<AdvancedVocabularyLesson />);

    // Resumes at Writing Insight once listening is completed.
    await screen.findByText('Nội dung tham khảo — không phải nơi nộp bài');
    expect(document.querySelector('textarea')).toBeNull();

    const writingLink = screen.getByRole('link', { name: /Mở bảng Writing để làm bài/ });
    expect(writingLink.getAttribute('href')).toBe('/writing/dashboard');

    const continueBtn = screen.getByRole('button', { name: /Tiếp tục sang Speaking Lab/ });
    fireEvent.click(continueBtn);

    await screen.findByText('Luyện nói riêng — không chấm mặc định');
    const speakingLink = screen.getByRole('link', { name: /Luyện nói ngay trên Speaking/ });
    expect(speakingLink.getAttribute('href')).toBe('/speaking');

    const backToClassLink = screen.getByRole('link', { name: /Quay lại lớp học/ });
    expect(backToClassLink.getAttribute('href')).toBe('/course/assigned');

    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Speaking Lab' })).toBeTruthy());
  });
});
