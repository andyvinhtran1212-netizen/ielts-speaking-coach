// PHONEGATE-0081 T020 (G11-T20): ExamEntryGate, ExamRoomShell narrow notice,
// and full-test device gating across Mock Exam, Reading, Listening, and Speaking.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ query: 'code=MOCK-01' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
const auth = vi.hoisted(() => ({
  status: 'signed-in',
  user: { id: 'learner-1', email: 'learner@example.test' } as { id: string; email: string } | null,
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => auth,
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import {
  resolveOuterViewportWindow,
  verifyServerAuthorizedMockSection,
} from '@/lib/use-full-test-gate';
import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';
import { ExamEntryGate } from '@/components/exam-room/exam-entry-gate';
import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import type { ExamRoomShellProps } from '@/components/exam-room/types';

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}

function shellProps(overrides: Partial<ExamRoomShellProps> = {}): ExamRoomShellProps {
  return {
    mode: 'test',
    surface: 'reading',
    isFullTest: true,
    attemptKey: 'att-1',
    title: 'Reading · Academic Test 1',
    subtitle: 'Passage 1 of 3',
    timer: { kind: 'countdown', remainingSeconds: 1200, onExpire: vi.fn() },
    saveStatus: { state: 'saved', lastSavedAt: new Date(2026, 10, 23, 10, 42) },
    sections: [{ id: 'p1', kind: 'passage', index: 1, firstQ: 1, lastQ: 1 }],
    questions: [{ q: 1, sectionId: 'p1', answered: false, flagged: false }],
    currentQ: 1,
    onJump: vi.fn(),
    layout: { kind: 'split', left: <p>Passage text</p>, right: <input aria-label="Answer 1" />, leftLabel: 'Passage', rightLabel: 'Questions' },
    submit: { label: 'Submit test', onSubmit: vi.fn(async () => {}) },
    exit: { href: '/reading/test', flush: vi.fn(async () => ({ unsaved: 0 })), losesWork: () => false },
    ownerKey: 'learner-1',
    track: vi.fn(),
    ...overrides,
  };
}

const READING_PAPER = (testType: 'full' | 'mini') => ({
  test_id: `read-${testType}`,
  title: testType === 'full' ? 'Full Reading Paper' : 'Mini Reading Paper',
  test_type: testType,
  time_limit_minutes: 60,
  total_questions: 1,
  passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Reading passage body.' }],
  questions: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Question 1' }],
});

const LISTENING_PAPER = (testType: 'full' | 'mini' | 'practice') => ({
  id: `listen-${testType}`,
  title: `${testType} Listening Paper`,
  test_type: testType,
  audio_url: 'https://fixture.test/audio.wav',
  sections: [{
    section_num: 1,
    title: 'Part 1',
    exercises: [{
      id: 'ex-1',
      exercise_type: 'dictation',
      payload: {
        questions: [{ q_num: 1, prompt: 'First answer' }],
        template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
      },
    }],
  }],
});

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  setViewportWidth(1024);
  nav.query = 'code=MOCK-01';
  auth.status = 'signed-in';
  auth.user = { id: 'learner-1', email: 'learner@example.test' };
  localStorage.clear();
  sessionStorage.clear();
  window.name = '';
  Object.assign(window, {
    renderMarkdown: (t: string) => `<p>${t}</p>`,
    __AVER_RUNTIME_CONFIG__: { environment: 'staging', examRoomSurfaces: ['reading', 'listening', 'mock'] },
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  window.name = '';
  window.history.replaceState(null, '', '/');
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
  delete (window as any).getSupabase;
  delete (window as any).MockHook;
});

describe('ExamEntryGate and ExamRoomShell narrow-screen guard', () => {
  it('holds SSR neutral, blocks enabled full-test entry at 390px without mounting child, and allows non-full tests (FR-050/FR-053)', async () => {
    const ssrHtml = renderToString(
      <ExamEntryGate enabled loadingFallback={<p data-testid="neutral-wait">Measuring</p>} surface="/mock-exam">
        <div data-testid="gated-child">Started</div>
      </ExamEntryGate>,
    );
    expect(ssrHtml).toContain('neutral-wait');
    expect(ssrHtml).not.toContain('gated-child');
    expect(ssrHtml).not.toContain('Full tests cannot be taken on a phone');

    setViewportWidth(390);
    const analyticsPost = vi.fn(async () => ({}));
    const mountedSpy = vi.fn();
    function AutoPostChild() {
      mountedSpy();
      return <div data-testid="gated-child">Started</div>;
    }
    (window as any).api = { post: analyticsPost };

    render(
      <ExamEntryGate enabled surface="/mock-exam" backHref="/tests" backLabel="Back to Mock tests">
        <AutoPostChild />
      </ExamEntryGate>,
    );
    expect(screen.getByText('Full tests cannot be taken on a phone')).toBeTruthy();
    expect(screen.queryByTestId('gated-child')).toBeNull();
    expect(mountedSpy).not.toHaveBeenCalled();
    expect(analyticsPost).toHaveBeenCalledWith('/api/analytics/events', {
      event_name: 'full_test_phone_blocked',
      event_data: { surface: '/mock-exam', width_bucket: '360-479' },
    });

    await act(async () => {
      setViewportWidth(1024);
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByTestId('gated-child')).toBeTruthy();
    expect(mountedSpy).toHaveBeenCalledTimes(1);

    cleanup();
    setViewportWidth(390);
    render(
      <ExamEntryGate enabled={false} surface="/reading/exam/session">
        <div data-testid="mini-child">Mini test ready</div>
      </ExamEntryGate>,
    );
    expect(screen.getByTestId('mini-child')).toBeTruthy();
    expect(screen.queryByText('Full tests cannot be taken on a phone')).toBeNull();
  });

  it('shows non-blocking FullTestNarrowNotice in ExamRoomShell only for non-embedded full tests when narrow (FR-052)', async () => {
    setViewportWidth(1024);
    render(<ExamRoomShell {...shellProps()} />);
    expect(screen.queryByText(/Your screen is now narrower than 768 pixels/)).toBeNull();

    await act(async () => {
      setViewportWidth(390);
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByText(/Your screen is now narrower than 768 pixels/)).toBeTruthy();
    expect(screen.getByLabelText('Answer 1')).toBeTruthy();

    await act(async () => {
      setViewportWidth(1024);
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.queryByText(/Your screen is now narrower than 768 pixels/)).toBeNull();

    cleanup();
    setViewportWidth(390);
    render(<ExamRoomShell {...shellProps({ embedded: true })} />);
    expect(screen.queryByText(/Your screen is now narrower than 768 pixels/)).toBeNull();

    cleanup();
    render(<ExamRoomShell {...shellProps({ isFullTest: false })} />);
    expect(screen.queryByText(/Your screen is now narrower than 768 pixels/)).toBeNull();
  });
});

describe('MockExamRunner full-test phone gate', () => {
  const sittingState = (status = 'waiting') => ({
    sitting: {
      id: 'sit-1',
      user_id: 'learner-1',
      status,
      active_section: status === 'lrw_in_progress' ? 'writing' : 'not_started',
      exam_mode: 'sequential',
      writing_submission: { task1: { text: '' }, task2: { text: '' } },
    },
    exam: {
      code: 'MOCK-01',
      reading_title: 'Mock Exam 01',
      reading_test_code: 'rt-1',
      listening_test_id: 'lt-1',
      writing_minutes: 60,
      review_sla_days: 3,
    },
    exam_mode: 'sequential',
    active_section: status === 'lrw_in_progress' ? 'writing' : 'not_started',
    section_time_left_seconds: 1800,
    section_duration_seconds: 3600,
  });

  it('blocks /mock-exam?code=MOCK-01 at 390px with 0 POST /sittings calls and allows after widen to 1024px', async () => {
    setViewportWidth(390);
    nav.query = 'code=MOCK-01';
    const post = vi.fn(async () => ({}));
    const postWith = vi.fn(async () => ({}));
    const getWith = vi.fn(async () => sittingState());
    (window as any).api = { get: getWith, getWith, post, postWith };

    render(<MockExamRunner />);
    expect(await screen.findByText('Full tests cannot be taken on a phone')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Mock tests' }).getAttribute('href')).toBe('/tests');
    const sittingPosts = [...post.mock.calls, ...postWith.mock.calls].filter((c) => String(c[0]).includes('/sittings'));
    expect(sittingPosts).toHaveLength(0);
    expect(post).toHaveBeenCalledWith('/api/analytics/events', {
      event_name: 'full_test_phone_blocked',
      event_data: { surface: '/mock-exam', width_bucket: '360-479' },
    });

    postWith.mockImplementation(async (path: string) => (path.includes('/sittings') ? { id: 'sit-1', created: true } : {}));
    await act(async () => {
      setViewportWidth(1024);
      window.dispatchEvent(new Event('resize'));
    });
    await waitFor(() => {
      const createdPosts = postWith.mock.calls.filter((c) => String(c[0]).includes('/api/mock-exams/MOCK-01/sittings'));
      expect(createdPosts).toHaveLength(1);
    });
  });

  it('shows alreadyRunning copy when /api/mock-exams reports open scheduled exam at 390px with 0 POST /sittings (Q29)', async () => {
    setViewportWidth(390);
    nav.query = 'code=SCHED-01';
    const post = vi.fn(async () => ({}));
    const postWith = vi.fn(async () => ({}));
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/mock-exams') {
        return {
          exams: [{ id: 'ex-s1', code: 'SCHED-01', title: 'Scheduled Mock', exam_mode: 'sequential', my_sitting_id: null, blocked_by_sitting_id: null }],
        };
      }
      return sittingState();
    });
    (window as any).api = { get: getWith, getWith, post, postWith };

    render(<MockExamRunner />);
    expect(await screen.findByText(/This exam is already running\. Open it on a computer or tablet now\./)).toBeTruthy();
    expect(postWith.mock.calls.filter((c) => String(c[0]).includes('/sittings'))).toHaveLength(0);

    cleanup();
    nav.query = 'code=RETAKE-01';
    getWith.mockImplementation(async (path: string) => {
      if (path === '/api/mock-exams') {
        return {
          exams: [{ id: 'ex-r1', code: 'RETAKE-01', title: 'Retake Mock', exam_mode: 'retake', my_sitting_id: null, blocked_by_sitting_id: null }],
        };
      }
      return sittingState();
    });
    render(<MockExamRunner />);
    expect(await screen.findByText(/Nothing has started and no AI credits were used\./)).toBeTruthy();
    expect(screen.queryByText(/This exam is already running\./)).toBeNull();
  });

  it('resumes ?sitting=sit-1 at 390px with 0 POST /sittings and keeps active sitting open on 1024 -> 390 shrink (Q28/FR-052)', async () => {
    setViewportWidth(1024);
    nav.query = 'code=MOCK-01';
    const postWith = vi.fn(async (path: string) => (path.includes('/sittings') ? { id: 'sit-1', created: true } : {}));
    const getWith = vi.fn(async () => sittingState('lrw_in_progress'));
    (window as any).api = { get: getWith, getWith, post: vi.fn(async () => ({})), postWith };

    render(<MockExamRunner />);
    await screen.findByText('Mock test · Mock Exam 01');

    await act(async () => {
      setViewportWidth(390);
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByText(/Your screen is now narrower than 768 pixels/)).toBeTruthy();
    expect(screen.queryByText('Full tests cannot be taken on a phone')).toBeNull();

    cleanup();
    setViewportWidth(390);
    nav.query = 'sitting=sit-1';
    const resumePost = vi.fn(async () => ({}));
    (window as any).api = { get: getWith, getWith, post: vi.fn(async () => ({})), postWith: resumePost };
    render(<MockExamRunner />);
    await screen.findByText('Mock test · Mock Exam 01');
    expect(await screen.findByText(/Your screen is now narrower than 768 pixels/)).toBeTruthy();
    expect(resumePost.mock.calls.filter((c) => String(c[0]).split('?')[0].endsWith('/sittings'))).toHaveLength(0);
  });

  it('continues a running mock sitting at 390px into Reading/Listening with no prior section attempt, keeping 0 new sittings (Q28)', async () => {
    setViewportWidth(1024);
    nav.query = 'code=MOCK-01';
    let currentSection: 'listening' | 'reading' = 'listening';
    const sittingPayload = () => ({
      sitting: {
        id: 'sit-q28',
        user_id: 'learner-1',
        status: 'lrw_in_progress',
        listening_attempt_id: 'att-l-done',
        reading_attempt_id: null,
        listening_submitted_at: currentSection === 'reading' ? '2026-12-06T03:00:00Z' : null,
        reading_submitted_at: null,
        writing_submitted_at: null,
        writing_submission: { task1: { text: '' }, task2: { text: '' } },
      },
      exam: {
        code: 'MOCK-01',
        reading_title: 'Mock Exam Q28',
        reading_test_code: 'read-full',
        listening_test_id: 'listen-full',
        writing_minutes: 60,
        review_sla_days: 3,
      },
      exam_mode: 'sequential',
      active_section: currentSection,
      section_time_left_seconds: 1800,
      section_duration_seconds: 3600,
    });
    const postWith = vi.fn(async (path: string) => (path.split('?')[0].endsWith('/sittings') ? { id: 'sit-q28', created: true } : {}));
    const getWith = vi.fn(async () => sittingPayload());
    (window as any).api = { get: getWith, getWith, post: vi.fn(async () => ({})), postWith };

    render(<MockExamRunner />);
    await screen.findByText('Mock test · Mock Exam Q28');
    const listeningIframe = await screen.findByTitle('listening test') as HTMLIFrameElement;
    expect(listeningIframe.getAttribute('src')).toContain('sitting_id=sit-q28');
    expect(listeningIframe.getAttribute('src')).toContain('mock_embed=1');

    await act(async () => {
      setViewportWidth(390);
      window.dispatchEvent(new Event('resize'));
    });
    expect(await screen.findByText(/Your screen is now narrower than 768 pixels/)).toBeTruthy();

    // Advance sitting to Reading (no reading attempt created yet), staying at 390px.
    currentSection = 'reading';
    cleanup();
    setViewportWidth(390);
    nav.query = 'sitting=sit-q28';
    const readingRunnerPost = vi.fn(async () => ({}));
    (window as any).api = { get: getWith, getWith, post: vi.fn(async () => ({})), postWith: readingRunnerPost };
    render(<MockExamRunner />);
    await screen.findByText('Mock test · Mock Exam Q28');
    const readingIframe = await screen.findByTitle('reading test') as HTMLIFrameElement;
    expect(readingIframe.getAttribute('src')).toContain('test_id=read-full');
    expect(readingIframe.getAttribute('src')).toContain('sitting_id=sit-q28');
    expect(readingRunnerPost.mock.calls.filter((c) => String(c[0]).split('?')[0].endsWith('/sittings'))).toHaveLength(0);

    // Mount the embedded Reading player with no prior Reading attempt at 390px:
    // server sitting state authorizes entry in the running sitting (`purpose: 'mock_delivery'`).
    cleanup();
    setViewportWidth(390);
    window.history.replaceState(null, '', readingIframe.getAttribute('src')!);
    let readingStarted = false;
    const readingPosts: unknown[] = [];
    const readingPostWith = vi.fn(async (path: string, body: unknown) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/attempts')) {
        readingStarted = true;
        readingPosts.push({ path, body });
        return { attempt_id: 'att-r-q28', renderer_affinity: 'next' };
      }
      if (cleanPath.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return {};
    });
    const readingGetWith = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/api/mock-exams/sittings/sit-q28')) return sittingPayload();
      if (cleanPath.endsWith('/boot')) {
        return {
          test: READING_PAPER('full'),
          in_progress: readingStarted
            ? {
                attempt_id: 'att-r-q28',
                attempt_purpose: 'mock_delivery',
                mock_sitting_id: 'sit-q28',
                started_at: new Date().toISOString(),
                time_limit_minutes: 60,
                answers: [],
                renderer_affinity: 'next',
              }
            : null,
        };
      }
      if (cleanPath.endsWith('/review-flags')) return { attempt_id: 'att-r-q28', protocol: 'question-cas-v1', review_flags: [] };
      return {};
    });
    (window as any).MockHook = { attach: vi.fn(async () => {}) };
    (window as any).api = { get: readingGetWith, getWith: readingGetWith, post: vi.fn(async () => ({})), postWith: readingPostWith, patchWith: vi.fn(async () => ({})) };
    render(<ReadingExamSession />);
    await screen.findByLabelText('Answer 1');
    expect(screen.queryByText('Full tests cannot be taken on a phone')).toBeNull();
    expect(readingPosts).toHaveLength(1);
    expect((readingPosts[0] as any).body).toMatchObject({ purpose: 'mock_delivery', mock_sitting_id: 'sit-q28' });

    // Embedded Listening with no prior Listening attempt also enters at 390px when server confirms live sitting.
    cleanup();
    currentSection = 'listening';
    setViewportWidth(390);
    window.history.replaceState(null, '', listeningIframe.getAttribute('src')!);
    let listeningStarted = false;
    const listeningPosts: unknown[] = [];
    const listeningAttemptObj = {
      attempt_id: 'att-l-q28',
      started_at: new Date().toISOString(),
      time_limit_minutes: 30,
      answers: [],
      renderer_affinity: 'next',
      attempt_purpose: 'mock_delivery',
      mock_sitting_id: 'sit-q28',
    };
    const listeningGet = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/api/mock-exams/sittings/sit-q28')) return sittingPayload();
      if (cleanPath.includes('/in-progress')) return { attempt: listeningStarted ? listeningAttemptObj : null };
      return LISTENING_PAPER('full');
    });
    const listeningGetWith = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/review-flags')) return { attempt_id: 'att-l-q28', protocol: 'question-cas-v1', review_flags: [] };
      if (cleanPath.includes('/in-progress')) return { attempt: listeningStarted ? listeningAttemptObj : null };
      return {};
    });
    const listeningPostWith = vi.fn(async (path: string, body: unknown) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/attempts')) {
        listeningStarted = true;
        listeningPosts.push({ path, body });
        return { attempt_id: 'att-l-q28', renderer_affinity: 'next' };
      }
      if (cleanPath.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return {};
    });
    (window as any).api = {
      get: listeningGet,
      getWith: listeningGetWith,
      post: vi.fn(async (p: string) => (p.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : {})),
      postWith: listeningPostWith,
      patchWith: vi.fn(async () => ({})),
    };
    render(<ListeningTestSession />);
    await screen.findByLabelText('Answer 1');
    expect(screen.queryByText('Full tests cannot be taken on a phone')).toBeNull();
    expect(listeningPosts).toHaveLength(1);
    expect((listeningPosts[0] as any).body).toMatchObject({ purpose: 'mock_delivery', mock_sitting_id: 'sit-q28' });
  });

  it('uses outer viewport width for embedded players at the 768px tablet boundary and rejects unstarted mock sittings at 390px', async () => {
    const paddedIframeWindow = { innerWidth: 736, top: { innerWidth: 768 }, parent: { innerWidth: 768 } } as unknown as Window;
    expect(resolveOuterViewportWindow(paddedIframeWindow, false).innerWidth).toBe(736);
    expect(resolveOuterViewportWindow(paddedIframeWindow, true).innerWidth).toBe(768);

    const waitingSittingOk = await verifyServerAuthorizedMockSection({
      sittingId: 'sit-wait',
      section: 'reading',
      paperId: 'read-full',
      get: async () => ({
        sitting: { id: 'sit-wait', user_id: 'learner-1', status: 'registered', writing_submission: { task1: { text: '' }, task2: { text: '' } } },
        exam: { reading_test_code: 'read-full', listening_test_id: 'listen-full' },
        exam_mode: 'sequential',
        active_section: 'not_started',
      }),
    });
    expect(waitingSittingOk).toBe(false);

    // At 768px boundary, embedded Reading and embedded Listening both auto-start with 0 phone block.
    setViewportWidth(768);
    window.history.replaceState(null, '', '/reading/exam/session?test_id=read-full&sitting_id=sit-768&mock_embed=1&from=mock');
    let rStarted = false;
    const rPosts: unknown[] = [];
    const rGetWith = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/boot')) {
        return {
          test: READING_PAPER('full'),
          in_progress: rStarted
            ? { attempt_id: 'att-r-768', attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-768', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next' }
            : null,
        };
      }
      if (cleanPath.endsWith('/review-flags')) return { attempt_id: 'att-r-768', protocol: 'question-cas-v1', review_flags: [] };
      return {};
    });
    const rPostWith = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/attempts')) { rStarted = true; rPosts.push(path); return { attempt_id: 'att-r-768', renderer_affinity: 'next' }; }
      if (cleanPath.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return {};
    });
    (window as any).MockHook = { attach: vi.fn(async () => {}) };
    (window as any).api = { get: rGetWith, getWith: rGetWith, post: vi.fn(async () => ({})), postWith: rPostWith, patchWith: vi.fn(async () => ({})) };
    render(<ReadingExamSession />);
    await screen.findByLabelText('Answer 1');
    expect(rPosts).toHaveLength(1);
    expect(screen.queryByText('Full tests cannot be taken on a phone')).toBeNull();

    cleanup();
    setViewportWidth(768);
    window.history.replaceState(null, '', '/listening/test/session?id=listen-full&sitting_id=sit-768&mock_embed=1&from=mock');
    let lStarted = false;
    const lPosts: unknown[] = [];
    const lAttempt = { attempt_id: 'att-l-768', started_at: new Date().toISOString(), time_limit_minutes: 30, answers: [], renderer_affinity: 'next', attempt_purpose: 'mock_delivery', mock_sitting_id: 'sit-768' };
    const lGet = vi.fn(async (path: string) => (path.includes('/in-progress') ? { attempt: lStarted ? lAttempt : null } : LISTENING_PAPER('full')));
    const lGetWith = vi.fn(async (path: string) => (path.endsWith('/review-flags') ? { attempt_id: 'att-l-768', protocol: 'question-cas-v1', review_flags: [] } : { attempt: lStarted ? lAttempt : null }));
    const lPostWith = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/attempts')) { lStarted = true; lPosts.push(path); return { attempt_id: 'att-l-768', renderer_affinity: 'next' }; }
      if (cleanPath.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return {};
    });
    (window as any).api = { get: lGet, getWith: lGetWith, post: vi.fn(async (p: string) => (p.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : {})), postWith: lPostWith, patchWith: vi.fn(async () => ({})) };
    render(<ListeningTestSession />);
    await screen.findByLabelText('Answer 1');
    expect(lPosts).toHaveLength(1);
    expect(screen.queryByText('Full tests cannot be taken on a phone')).toBeNull();
  });
});

describe('ReadingExamSession full-test phone gate', () => {
  function setupReading(testType: 'full' | 'mini', inProgress: unknown = null) {
    const attemptPosts: unknown[] = [];
    const post = vi.fn(async () => ({}));
    const postWith = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/attempts')) {
        attemptPosts.push(path);
        return { attempt_id: 'att-r-1', renderer_affinity: 'next' };
      }
      if (cleanPath.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return {};
    });
    const getWith = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/boot')) {
        return {
          test: READING_PAPER(testType),
          in_progress: inProgress,
        };
      }
      if (cleanPath.endsWith('/review-flags')) return { attempt_id: 'att-r-1', protocol: 'question-cas-v1', review_flags: [] };
      return {};
    });
    (window as any).api = { get: getWith, getWith, post, postWith, patchWith: vi.fn(async () => ({ attempt_id: 'att-r-1' })) };
    return { attemptPosts, post, postWith };
  }

  it('blocks full Reading at 390px (including mock_embed=1) with 0 POST /attempts, while mini & assigned_practice stay open', async () => {
    setViewportWidth(390);
    window.history.replaceState(null, '', '/reading/exam/session?test_id=read-full&mock_embed=1&sitting_id=sit-1');
    const embedMock = setupReading('full', null);
    render(<ReadingExamSession />);
    expect(await screen.findByText('Full tests cannot be taken on a phone')).toBeTruthy();
    expect(embedMock.attemptPosts).toHaveLength(0);

    cleanup();
    window.history.replaceState(null, '', '/reading/exam/session?test_id=read-mini');
    const mini = setupReading('mini', null);
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
    await waitFor(() => expect(mini.attemptPosts).toHaveLength(1));

    cleanup();
    window.history.replaceState(null, '', '/reading/exam/session?test_id=read-full&class_item=ci-1');
    const assigned = setupReading('full', null);
    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
    await waitFor(() => expect(assigned.attemptPosts).toHaveLength(1));
  });

  it('starts full Reading at 1024px and renders non-blocking FullTestNarrowNotice on 1024 -> 390 shrink (FR-052)', async () => {
    setViewportWidth(1024);
    window.history.replaceState(null, '', '/reading/exam/session?test_id=read-full');
    let started = false;
    const postWith = vi.fn(async (path: string) => {
      if (path.endsWith('/attempts')) {
        started = true;
        return { attempt_id: 'att-r-1', renderer_affinity: 'next' };
      }
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      return {};
    });
    const getWith = vi.fn(async (path: string) => {
      if (path.endsWith('/boot')) {
        return {
          test: READING_PAPER('full'),
          in_progress: started
            ? { attempt_id: 'att-r-1', started_at: new Date().toISOString(), time_limit_minutes: 60, answers: [], renderer_affinity: 'next' }
            : null,
        };
      }
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-r-1', protocol: 'question-cas-v1', review_flags: [] };
      return {};
    });
    (window as any).api = { get: getWith, getWith, post: vi.fn(async () => ({})), postWith, patchWith: vi.fn(async () => ({})) };

    render(<ReadingExamSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
    await screen.findByLabelText('Answer 1');
    expect(screen.queryByText(/Your screen is now narrower than 768 pixels/)).toBeNull();

    await act(async () => {
      setViewportWidth(390);
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByText(/Your screen is now narrower than 768 pixels/)).toBeTruthy();
    expect(screen.getByLabelText('Answer 1')).toBeTruthy();
  });
});

describe('ListeningTestSession full-test phone gate', () => {
  function setupListening(testType: 'full' | 'mini' | 'practice') {
    const attemptPosts: unknown[] = [];
    let created = false;
    const attemptObj = {
      attempt_id: 'att-l-1',
      started_at: new Date().toISOString(),
      time_limit_minutes: 30,
      answers: [],
      renderer_affinity: 'next',
      attempt_purpose: 'practice',
    };
    const get = vi.fn(async (path: string) => {
      if (path.includes('/in-progress')) return { attempt: created ? attemptObj : null };
      return LISTENING_PAPER(testType);
    });
    const getWith = vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-l-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: created ? attemptObj : null };
      return {};
    });
    const postWith = vi.fn(async (path: string) => {
      const cleanPath = path.split('?')[0];
      if (cleanPath.endsWith('/attempts')) {
        created = true;
        attemptPosts.push(path);
        return { attempt_id: 'att-l-1', renderer_affinity: 'next' };
      }
      if (cleanPath.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      return {};
    });
    const post = vi.fn(async (path: string) => (path.endsWith('/renderer-affinity') ? { renderer_affinity: 'next' } : {}));
    (window as any).api = { get, getWith, post, postWith, patchWith: vi.fn(async () => ({})) };
    return { attemptPosts, post };
  }

  it('blocks full Listening at 390px (including mock_embed=1) with 0 POST /attempts, while mini/practice/assigned_practice open', async () => {
    setViewportWidth(390);
    window.history.replaceState(null, '', '/listening/test/session?id=listen-full&mock_embed=1&sitting_id=sit-1');
    const embedMock = setupListening('full');
    render(<ListeningTestSession />);
    expect(await screen.findByText('Full tests cannot be taken on a phone')).toBeTruthy();
    expect(embedMock.attemptPosts).toHaveLength(0);

    cleanup();
    window.history.replaceState(null, '', '/listening/test/session?id=listen-mini');
    const mini = setupListening('mini');
    render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
    await waitFor(() => expect(mini.attemptPosts).toHaveLength(1));

    cleanup();
    window.history.replaceState(null, '', '/listening/test/session?id=listen-full&class_item=ci-1');
    const assigned = setupListening('full');
    render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
    await waitFor(() => expect(assigned.attemptPosts).toHaveLength(1));
  });

  it('starts full Listening at 1024px and keeps active test open with FullTestNarrowNotice on 1024 -> 390 shrink (FR-052)', async () => {
    setViewportWidth(1024);
    window.history.replaceState(null, '', '/listening/test/session?id=listen-full');
    setupListening('full');

    render(<ListeningTestSession />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
    await screen.findByLabelText('Answer 1');
    expect(screen.queryByText(/Your screen is now narrower than 768 pixels/)).toBeNull();

    await act(async () => {
      setViewportWidth(390);
      window.dispatchEvent(new Event('resize'));
    });
    expect(await screen.findByText(/Your screen is now narrower than 768 pixels/)).toBeTruthy();
    expect(screen.getByLabelText('Answer 1')).toBeTruthy();
  });
});

describe('Speaking full-test phone gate', () => {
  function setupSpeaking() {
    const userId = '550e8400-e29b-41d4-a716-446655440000';
    auth.user = { id: userId, email: 'learner@example.test' };
    const post = vi.fn(async () => ({}));
    const postWith = vi.fn(async (_path: string, body: Record<string, unknown>) => ({ session_id: 'sp-1', mode: body?.mode }));
    const get = vi.fn(async (path: string) => {
      if (path === '/auth/me') return { id: userId, email: 'learner@example.test', permissions: ['all'] };
      if (path.startsWith('/topics?')) return [{ title: 'Daily Life', category: 'Public' }];
      return [];
    });
    (window as any).api = { get, getWith: get, post, postWith };
    (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: userId }, access_token: 'tok' } } }) } });
    return { get, post, postWith };
  }

  it('blocks Full Test on /speaking at 390px with 0 POST /sessions while Practice/Part-by-Part stay open, and restores on 1024px', async () => {
    setViewportWidth(390);
    const { get, post, postWith } = setupSpeaking();

    render(<><SpeakingShell /><SpeakingBehavior /></>);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/auth/me'));

    // Opening Practice at 390px must stay open and emit 0 phone-block events.
    fireEvent.click(document.querySelector('.mode-card[data-mode="practice"]')!);
    expect(document.getElementById('tab-practice')?.classList.contains('active')).toBe(true);
    expect(post).not.toHaveBeenCalled();

    // Opening Full Test tab at 390px blocks #ft-start and emits full_test_phone_blocked.
    fireEvent.click(document.querySelector('.mode-card[data-mode="fulltest"]')!);
    const fullTab = document.getElementById('tab-fulltest')!;
    expect(fullTab.classList.contains('active')).toBe(true);
    expect(await within(fullTab).findByText('Full tests cannot be taken on a phone')).toBeTruthy();
    expect((document.getElementById('ft-start')!.closest('[hidden]') as HTMLElement | null)).toBeTruthy();
    await waitFor(() => {
      expect(post).toHaveBeenCalledWith('/api/analytics/events', {
        event_name: 'full_test_phone_blocked',
        event_data: { surface: '/speaking', width_bucket: '360-479' },
      });
    });

    // Even a programmatic click on #ft-start while blocked creates 0 full-test sessions.
    fireEvent.click(document.getElementById('ft-start')!);
    expect(postWith).not.toHaveBeenCalled();

    // Widening to 1024px reveals #ft-start and allows starting a full test.
    await act(async () => {
      setViewportWidth(1024);
      window.dispatchEvent(new Event('resize'));
    });
    expect(within(fullTab).queryByText('Full tests cannot be taken on a phone')).toBeNull();
    expect(document.getElementById('ft-start')!.closest('[data-fulltest-blocked]')?.getAttribute('data-fulltest-blocked')).toBe('false');
    fireEvent.click(document.getElementById('ft-start')!);
    await waitFor(() => {
      const sessionStarts = postWith.mock.calls.filter((c) => c[0] === '/sessions' && (c[1] as any)?.mode === 'test_full');
      expect(sessionStarts).toHaveLength(1);
    });
  });

  it('shows FullTestNarrowNotice on /practice/session only during active test_full and never during practice (FR-052/FR-053)', async () => {
    setViewportWidth(390);
    const fullPlayer = new SpeakingPlayerController({ document });
    fullPlayer.currentState = 'prep';
    fullPlayer.updateView('frame', { examRoomMode: true, examRoomSessionMode: 'test_full' });
    fullPlayer.updateView('prep', { inlineRecordingVisible: true });

    render(<PracticePageShell player={fullPlayer as any} />);
    await screen.findByRole('timer');
    expect(await screen.findByText(/Your screen is now narrower than 768 pixels/)).toBeTruthy();

    cleanup();
    const practicePlayer = new SpeakingPlayerController({ document });
    practicePlayer.currentState = 'prep';
    practicePlayer.updateView('frame', { examRoomMode: true, examRoomSessionMode: 'practice' });
    practicePlayer.updateView('prep', { inlineRecordingVisible: true });

    render(<PracticePageShell player={practicePlayer as any} />);
    await screen.findByRole('timer');
    expect(screen.queryByText(/Your screen is now narrower than 768 pixels/)).toBeNull();

    cleanup();
    const legacyPartPlayer = new SpeakingPlayerController({ document });
    legacyPartPlayer.currentState = 'prep';
    legacyPartPlayer.updateView('frame', { examRoomMode: false, testModeBannerVisible: true, fullTestMode: false });

    render(<PracticePageShell player={legacyPartPlayer as any} />);
    expect(screen.getByText(/TEST MODE/)).toBeTruthy();
    expect(screen.queryByText(/Your screen is now narrower than 768 pixels/)).toBeNull();

    cleanup();
    const legacyFullPlayer = new SpeakingPlayerController({ document });
    legacyFullPlayer.currentState = 'prep';
    legacyFullPlayer.updateView('frame', { examRoomMode: false, testModeBannerVisible: true, fullTestMode: true });

    render(<PracticePageShell player={legacyFullPlayer as any} />);
    expect(await screen.findByText(/Your screen is now narrower than 768 pixels/)).toBeTruthy();
  });
});
