import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MockExamRoom } from '../../app/(authed-mock-exam)/mock-exam/mock-exam-room';

afterEach(cleanup);

function makeState(speakingResume: { hasInProgress: boolean; expiredRestart: boolean; sessionId: string | null }) {
  return {
    sitting: {
      id: 'sit-1',
      status: 'speaking_pending',
      assignedSkills: ['speaking'],
      listeningSubmittedAt: null,
      readingSubmittedAt: null,
      writingSubmittedAt: null,
      speakingCompletedAt: null,
      listeningStartedAt: null,
      readingStartedAt: null,
      writingStartedAt: null,
      writingSubmission: { task1: '', task2: '' },
    },
    exam: {
      listeningTestId: null,
      readingTestCode: null,
      readingTitle: '',
      writingTask1: null,
      writingTask2: null,
      speakingTopicSet: {},
      hasSpeaking: true,
      totalMinutes: 150,
      readingMinutes: 60,
      writingMinutes: 60,
      reviewSlaDays: 3,
    },
    examMode: 'retake',
    assignedSkills: ['speaking'],
    activeSection: 'not_started',
    collectedSection: null,
    sectionTimeLeftSeconds: null,
    sectionDurationSeconds: null,
    selfPaced: null,
    speakingResume,
  } as any;
}

describe('MockExamRoom Speaking resume button & 24h expiry notice (Mục 847)', () => {
  it('shows Continue Speaking → when an active attempt exists', () => {
    render(
      <MockExamRoom
        state={makeState({ hasInProgress: true, expiredRestart: false, sessionId: 's-p1' })}
        view="submitted"
        section={null}
        remaining={null}
        starting={null}
        startError={null}
        openingSpeaking={false}
        onStart={vi.fn()}
        onSpeaking={vi.fn()}
        onSubmit={vi.fn()}
        onRefresh={vi.fn()}
        capture={null}
      />,
    );
    expect(screen.getByRole('button', { name: 'Continue Speaking →' })).toBeTruthy();
  });

  it('shows 24-hour expiry notice and Start Speaking → after expiry', () => {
    render(
      <MockExamRoom
        state={makeState({ hasInProgress: false, expiredRestart: true, sessionId: null })}
        view="submitted"
        section={null}
        remaining={null}
        starting={null}
        startError={null}
        openingSpeaking={false}
        onStart={vi.fn()}
        onSpeaking={vi.fn()}
        onSubmit={vi.fn()}
        onRefresh={vi.fn()}
        capture={null}
      />,
    );
    expect(screen.getByRole('button', { name: 'Start Speaking →' })).toBeTruthy();
    expect(screen.getByText(/expired after 24 hours/i)).toBeTruthy();
  });
});
