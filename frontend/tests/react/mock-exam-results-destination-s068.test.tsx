import { cleanup, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({ status: 'signed-in' as const, user: { id: 'learner-s068' } }));
const nav = vi.hoisted(() => ({ search: 'sitting=sit-s068' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(nav.search) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { MockExamRoom, type MockExamRoomProps } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-room';
import { MockExamRunner, type MockState } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';

function makeSubmittedState(reviewSlaDays = 5): MockState {
  return {
    sitting: {
      id: 'sit-s068',
      userId: 'learner-s068',
      status: 'all_submitted',
      listeningAttemptId: 'la',
      readingAttemptId: 'ra',
      listeningSubmittedAt: '2026-12-08T01:00:00Z',
      readingSubmittedAt: '2026-12-08T02:00:00Z',
      writingSubmittedAt: '2026-12-08T03:00:00Z',
      writingSubmission: {
        task1: { text: 'Task 1', submittedAt: '2026-12-08T03:00:00Z' },
        task2: { text: 'Task 2', submittedAt: '2026-12-08T03:00:00Z' },
      },
    },
    exam: {
      listeningTestId: 'lt',
      readingTestCode: 'rt',
      readingTitle: 'December Mock',
      writingTask1: null,
      writingTask2: null,
      speakingTopicSet: {},
      writingMinutes: 60,
      reviewSlaDays,
    },
    examMode: 'sequential',
    assignedSkills: null,
    activeSection: 'completed',
    collectedSection: null,
    sectionTimeLeftSeconds: null,
    sectionDurationSeconds: null,
  };
}

function makeRoomProps(overrides: Partial<MockExamRoomProps> = {}): MockExamRoomProps {
  return {
    loading: false,
    fatal: null,
    linkError: false,
    onReload: vi.fn(),
    state: makeSubmittedState(5),
    view: 'submitted',
    code: 'DEC',
    ownerKey: 'learner-s068',
    connection: null,
    collecting: false,
    section: null,
    remaining: 0,
    timerLive: false,
    frameSrc: null,
    frameRef: createRef<HTMLIFrameElement>(),
    renderWriting: () => null,
    capture: null,
    session: 'active',
    saveLocalCopy: () => true,
    canWrite: true,
    onWriteRightChange: vi.fn(),
    reloadFromServer: vi.fn(async () => {}),
    starting: null,
    startError: null,
    onStart: vi.fn(),
    onSpeaking: vi.fn(),
    openingSpeaking: false,
    outcome: null,
    onRetrySubmit: vi.fn(),
    flushForExit: vi.fn(async () => ({ unsaved: 0 })),
    ...overrides,
  };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
});

it('directs submitted MockExamRoom screen to /tests ("Mock Tests page" / "trang Thi thử")', () => {
  render(<MockExamRoom {...makeRoomProps()} />);

  expect(screen.getByText(/will appear on the Mock Tests page/i)).toBeTruthy();
  expect(screen.getByText(/sẽ hiện ở trang Thi thử/)).toBeTruthy();
  expect(screen.queryByText(/home page|trang chủ/i)).toBeNull();

  const backLink = screen.getByRole('link', { name: 'Back to Mock Tests' });
  expect(backLink.getAttribute('href')).toBe('/tests');
});

it('directs submitted MockExamRunner screen to /tests for both v1 and v2 learners', async () => {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: [] };
  vi.stubGlobal('location', {
    href: 'https://app.invalid/mock-exam?sitting=sit-s068',
    pathname: '/mock-exam',
    search: '?sitting=sit-s068',
    assign: vi.fn(),
    replace: vi.fn(),
  });
  const getMockState = vi.fn(async () => ({
    sitting: {
      id: 'sit-s068',
      user_id: 'learner-s068',
      status: 'all_submitted',
      listening_attempt_id: 'la',
      reading_attempt_id: 'ra',
      listening_submitted_at: '2026-12-08T01:00:00Z',
      reading_submitted_at: '2026-12-08T02:00:00Z',
      writing_submitted_at: '2026-12-08T03:00:00Z',
    },
    exam: {
      reading_title: 'December Mock',
      review_sla_days: 4,
      writing_minutes: 60,
    },
    exam_mode: 'sequential',
    active_section: 'done',
  }));
  const postStub = vi.fn(async () => ({}));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: getMockState,
      getWith: getMockState,
      post: postStub,
      postWith: postStub,
    },
  });

  render(<MockExamRunner />);

  await screen.findByRole('heading', { name: 'Test collected' });
  expect(screen.getByText(/Your scores will appear on the/)).toBeTruthy();
  expect(screen.queryByText(/home page|Back to home/i)).toBeNull();

  const inlineLink = screen.getByRole('link', { name: 'Mock Tests page' });
  expect(inlineLink.getAttribute('href')).toBe('/tests');
  const buttonLink = screen.getByRole('link', { name: 'Back to Mock Tests' });
  expect(buttonLink.getAttribute('href')).toBe('/tests');
});
