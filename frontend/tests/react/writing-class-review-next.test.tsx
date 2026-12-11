import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const params = vi.hoisted(() => new URLSearchParams('essay_id=essay-w-1&from=my-class'));
const openAssignmentMock = vi.hoisted(() => vi.fn(async () => undefined));
const learnerV2 = vi.hoisted(() => ({ state: 'off' as 'off' | 'on', accountId: 'learner-wr-1' }));

vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: learnerV2.accountId } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: learnerV2.state, accountId: learnerV2.accountId }),
}));
vi.mock('@/lib/class-assignment-open', () => ({
  openClassAssignment: openAssignmentMock,
}));

import { createWritingAdmissionController } from '@/lib/writing-admission.mjs';
import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';

const ESSAY_PAYLOAD = {
  essay: {
    id: 'essay-w-1',
    status: 'delivered',
    task_type: 'task2',
    prompt_text: 'Topic 1',
    essay_text: 'Essay text body',
    created_at: '2026-12-01T00:00:00Z',
  },
  feedback: {
    overall_band_score: 7.0,
    band_source: 'ai',
    feedback_json: {
      overallBandScore: 7.0,
      criteriaFeedback: {},
      mistakeAnalysis: [],
      keyTakeaways: { strengths: [], areasForImprovement: [] },
    },
  },
  instructor_note: null,
};

function makeClassResponse(
  assignments: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
) {
  const submitted = assignments.filter((row) => Boolean(row.submitted_at)).length;
  const late = assignments.filter((row) => row.is_late === true).length;
  const missing = assignments.filter((row) => row.is_missing === true).length;
  const todo = assignments.length - submitted - missing;
  return {
    has_class: true,
    class: { id: 'cls-1', name: 'IELTS 6.5', status: 'active' },
    classes: [{ id: 'cls-1', name: 'IELTS 6.5', status: 'active' }],
    assignments,
    lessons: [],
    progress: {
      total: assignments.length,
      submitted,
      todo,
      missing,
      late,
      on_time_pct: submitted ? Math.round(((submitted - late) / submitted) * 100) : null,
    },
    degraded: [],
    ...overrides,
  };
}

function makeRow(opts: {
  itemId: string;
  title: string;
  skill: 'writing' | 'listening' | 'reading';
  submittedAt?: string | null;
  dueAt?: string | null;
  resultPath?: string | null;
  reviewState?: string | null;
  band?: number | null;
}) {
  return {
    item_id: opts.itemId,
    state: opts.submittedAt ? 'submitted' : 'assigned',
    submitted_at: opts.submittedAt ?? null,
    score: null,
    passed_at: null,
    course_action: null,
    writing_expected: opts.skill === 'writing' ? false : null,
    is_late: false,
    is_missing: false,
    review_state: opts.reviewState ?? null,
    band: opts.band ?? null,
    result_path: opts.resultPath ?? null,
    assignment: {
      id: `asg-${opts.itemId}`,
      cohort_id: 'cls-1',
      title: opts.title,
      skill: opts.skill,
      due_at: opts.dueAt ?? null,
      content_config: {},
    },
  };
}

function stubResultEnv(classPayload: unknown | (() => Promise<unknown>)) {
  const assignCalls: string[] = [];
  const classApiCalls: string[] = [];

  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    value: {
      SECTION_KEYS: {},
      SECTION_RENDERERS: {},
      hasAIContent: () => false,
      emptyShape: () => '',
      renderInstructorNote: () => '',
    },
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false }),
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...window.location,
      assign: vi.fn((href: string) => { assignCalls.push(href); }),
    },
  });

  const api = {
    get: vi.fn(async (path: string) => {
      if (path === '/api/writing/my-essays/essay-w-1') return ESSAY_PAYLOAD;
      if (path === '/api/writing/my-essays/essay-w-1/regrade-request') return { request: null };
      if (path === '/api/writing/tips') return { tips: [] };
      return {};
    }),
    getWith: vi.fn(async (path: string) => {
      classApiCalls.push(path);
      if (path === '/api/class/me') {
        return typeof classPayload === 'function' ? await classPayload() : classPayload;
      }
      return {};
    }),
    post: vi.fn(async () => ({})),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });

  return { assignCalls, classApiCalls };
}

beforeEach(() => {
  learnerV2.state = 'off';
  learnerV2.accountId = 'learner-wr-1';
  params.set('essay_id', 'essay-w-1');
  params.set('from', 'my-class');
  openAssignmentMock.mockClear();
  window.sessionStorage.clear();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).getSupabase;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).getSupabase;
});

describe('CLASS-REVIEW-NEXT-WR-1 (khung v1 /writing/result from=my-class)', () => {
  it('shows Lớp học của tôi and Bài giao tiếp theo for Writing, navigating to /writing/dashboard?assignment_id=<id>', async () => {
    const { assignCalls } = stubResultEnv(makeClassResponse([
      makeRow({
        itemId: 'w-1',
        title: 'Task 2 Essay 1 (Current)',
        skill: 'writing',
        submittedAt: '2026-12-01T00:00:00Z',
        reviewState: 'returned',
        band: 7.0,
        resultPath: '/writing/result?essay_id=essay-w-1',
      }),
      makeRow({
        itemId: 'w-2',
        title: 'Task 2 Essay 2',
        skill: 'writing',
        dueAt: '2026-12-15T12:00:00Z',
      }),
      makeRow({
        itemId: 'l-1',
        title: 'Listening Homework',
        skill: 'listening',
        dueAt: '2026-12-14T12:00:00Z',
      }),
    ]));

    render(<WritingResultBehavior />);
    await screen.findByText('Essay text body');

    // W2: top header back link + bottom section back link go to /course/assigned
    const backLinks = screen.getAllByRole('link', { name: /Lớp học của tôi/ });
    expect(backLinks.length).toBeGreaterThanOrEqual(2);
    backLinks.forEach((link) => expect(link.getAttribute('href')).toBe('/course/assigned'));

    // W3: next assignment prioritizes Writing ('Task 2 Essay 2') over Listening
    const nextBtn = await screen.findByRole('button', { name: 'Bài giao tiếp theo: Task 2 Essay 2' });
    fireEvent.click(nextBtn);

    expect(assignCalls).toEqual(['/writing/dashboard?assignment_id=asg-w-2']);
    expect(openAssignmentMock).not.toHaveBeenCalled();
  });

  it('delegates non-Writing next class assignment to openClassAssignment', async () => {
    stubResultEnv(makeClassResponse([
      makeRow({
        itemId: 'w-1',
        title: 'Task 2 Essay 1 (Current)',
        skill: 'writing',
        submittedAt: '2026-12-01T00:00:00Z',
        reviewState: 'returned',
        band: 7.0,
        resultPath: '/writing/result?essay_id=essay-w-1',
      }),
      makeRow({
        itemId: 'r-2',
        title: 'Reading Passage Next',
        skill: 'reading',
        dueAt: '2026-12-14T12:00:00Z',
      }),
    ]));

    render(<WritingResultBehavior />);
    const nextBtn = await screen.findByRole('button', { name: 'Bài giao tiếp theo: Reading Passage Next' });
    fireEvent.click(nextBtn);

    await waitFor(() => expect(openAssignmentMock).toHaveBeenCalledTimes(1));
    expect((openAssignmentMock.mock.calls[0][0] as any).itemId).toBe('r-2');
  });

  it('hides Bài giao tiếp theo and keeps ← Lớp học của tôi when 0 remaining or /api/class/me degraded/error', async () => {
    // 1) Empty remaining assignments
    stubResultEnv(makeClassResponse([
      makeRow({
        itemId: 'w-1',
        title: 'Task 2 Essay 1 (Current)',
        skill: 'writing',
        submittedAt: '2026-12-01T00:00:00Z',
        reviewState: 'returned',
        band: 7.0,
        resultPath: '/writing/result?essay_id=essay-w-1',
      }),
    ]));

    render(<WritingResultBehavior />);
    await screen.findByText('Essay text body');
    await waitFor(() => {
      expect(screen.getAllByRole('link', { name: /Lớp học của tôi/ }).length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByRole('button', { name: /Bài giao tiếp theo/ })).toBeNull();

    // 2) Degraded /api/class/me -> no blocking error, only back-to-class exit
    cleanup();
    stubResultEnv(makeClassResponse([], { degraded: ['assignments'] }));
    render(<WritingResultBehavior />);
    await screen.findByText('Essay text body');
    expect(screen.getAllByRole('link', { name: /Lớp học của tôi/ }).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('button', { name: /Bài giao tiếp theo/ })).toBeNull();

    // 3) Network error from /api/class/me -> still renders ← Lớp học của tôi without blocking error
    cleanup();
    stubResultEnv(async () => { throw new Error('Network error'); });
    render(<WritingResultBehavior />);
    await screen.findByText('Essay text body');
    expect(screen.getAllByRole('link', { name: /Lớp học của tôi/ }).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('button', { name: /Bài giao tiếp theo/ })).toBeNull();
  });

  it('keeps default Bài viết của tôi flow and does not fetch /api/class/me when from=my-class is absent', async () => {
    params.delete('from');
    const { classApiCalls } = stubResultEnv(makeClassResponse([
      makeRow({ itemId: 'w-2', title: 'Task 2 Essay 2', skill: 'writing' }),
    ]));

    render(<WritingResultBehavior />);
    await screen.findByText('Essay text body');

    const backLink = screen.getByRole('link', { name: /Bài viết của tôi/ });
    expect(backLink.getAttribute('href')).toBe('/writing/dashboard');
    expect(screen.queryByRole('link', { name: /Lớp học của tôi/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Bài giao tiếp theo/ })).toBeNull();
    expect(classApiCalls).toEqual([]);
  });

  it('starts an unstarted next Writing assignment via strict admission when writingAdmissionEnabled is true and sessionStorage is empty', async () => {
    const accountUuid = '11111111-1111-4111-8111-111111111111';
    const nextAssignmentUuid = '22222222-2222-4222-8222-222222222222';
    const commandUuid = '33333333-3333-4333-8333-333333333333';
    const episodeUuid = '44444444-4444-4444-8444-444444444444';
    const epochUuid = '55555555-5555-4555-8555-555555555555';
    learnerV2.accountId = accountUuid;
    (window as any).__AVER_RUNTIME_CONFIG__ = { writingAdmissionEnabled: true };
    (window as any).getSupabase = () => ({
      auth: {
        getSession: async () => ({
          data: { session: { user: { id: accountUuid }, access_token: 'tok-wr-1' } },
        }),
      },
    });

    const nextRow = {
      ...makeRow({
        itemId: 'w-2',
        title: 'Unstarted Admission Essay',
        skill: 'writing',
        dueAt: '2026-12-15T12:00:00Z',
      }),
      assignment: {
        id: nextAssignmentUuid,
        cohort_id: 'cls-1',
        title: 'Unstarted Admission Essay',
        skill: 'writing',
        due_at: '2026-12-15T12:00:00Z',
        content_config: {},
      },
    };
    const { assignCalls } = stubResultEnv(makeClassResponse([
      makeRow({
        itemId: 'w-1',
        title: 'Task 2 Essay 1 (Current)',
        skill: 'writing',
        submittedAt: '2026-12-01T00:00:00Z',
        reviewState: 'returned',
        band: 7.0,
        resultPath: '/writing/result?essay_id=essay-w-1',
      }),
      nextRow,
    ]));

    const admissionAck = (phase: 'accepted' | 'bound') => ({
      assignment_id: nextAssignmentUuid,
      started: phase === 'bound',
      command: {
        command_id: commandUuid,
        episode_id: episodeUuid,
        activity_epoch_id: epochUuid,
        phase,
        generation: 0,
        execute_before: '2026-12-15T12:02:00Z',
      },
      timer: {
        status: phase === 'bound' ? 'in_progress' : 'pending',
        is_timed: false,
        time_limit_minutes: null,
        started_at: phase === 'bound' ? '2026-12-11T12:00:00Z' : null,
        expires_at: null,
        time_remaining_seconds: null,
        is_expired: false,
        auto_submitted: false,
      },
    });

    const admissionCalls: string[] = [];
    const api = (window as any).api;
    const baseGetWith = api.getWith;
    api.getWith = vi.fn(async (path: string) => {
      admissionCalls.push(`GET ${path}`);
      if (path === `/api/writing/my-assignments/${nextAssignmentUuid}/entry`) {
        const { command: _cmd, ...entry } = admissionAck('accepted');
        return { ...entry, kind: 'eligible' };
      }
      if (path === `/api/writing/my-assignments/${nextAssignmentUuid}/admissions/${commandUuid}`) {
        return admissionAck('bound');
      }
      return baseGetWith(path);
    });
    api.postWith = vi.fn(async (path: string) => {
      admissionCalls.push(`POST ${path}`);
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/admissions')) return admissionAck('accepted');
      if (path.endsWith('/execute')) return admissionAck('bound');
      return {};
    });

    render(<WritingResultBehavior />);
    const nextBtn = await screen.findByRole('button', { name: 'Bài giao tiếp theo: Unstarted Admission Essay' });
    fireEvent.click(nextBtn);

    await waitFor(() => {
      expect(assignCalls).toEqual([`/writing/dashboard?assignment_id=${nextAssignmentUuid}`]);
    });
    expect(admissionCalls).toEqual([
      'GET /api/class/me',
      `POST /api/writing/my-assignments/${nextAssignmentUuid}/renderer-affinity`,
      `GET /api/writing/my-assignments/${nextAssignmentUuid}/entry`,
      `POST /api/writing/my-assignments/${nextAssignmentUuid}/admissions`,
      `POST /api/writing/my-assignments/${nextAssignmentUuid}/admissions/${commandUuid}/execute`,
    ]);

    const stored = JSON.parse(window.sessionStorage.getItem(`aver:writing-admission:v1:${accountUuid}:${nextAssignmentUuid}`) || 'null');
    expect(stored).toMatchObject({
      v: 1,
      accountId: accountUuid,
      assignmentId: nextAssignmentUuid,
      commandId: commandUuid,
      state: 'complete',
    });

    // Dashboard's recovery-only openSubmitModal(..., false) recovers this saved intent cleanly.
    const recoveryController = createWritingAdmissionController({
      getAccountId: async () => accountUuid,
      getStorage: () => window.sessionStorage,
      request: (method: string, path: string, body: unknown) => (
        method === 'GET' ? api.getWith(path) : api.postWith(path, body)
      ),
    });
    const recovered = await recoveryController.enter(accountUuid, nextAssignmentUuid, { allowCreate: false });
    expect(recovered.command.phase).toBe('bound');
  });

  it('surfaces admission error inline without navigating when starting the next Writing assignment fails', async () => {
    const accountUuid = '11111111-1111-4111-8111-111111111111';
    const nextAssignmentUuid = '22222222-2222-4222-8222-222222222222';
    learnerV2.accountId = accountUuid;
    (window as any).__AVER_RUNTIME_CONFIG__ = { writingAdmissionEnabled: true };

    const { assignCalls } = stubResultEnv(makeClassResponse([
      makeRow({
        itemId: 'w-1',
        title: 'Task 2 Essay 1 (Current)',
        skill: 'writing',
        submittedAt: '2026-12-01T00:00:00Z',
        reviewState: 'returned',
        band: 7.0,
        resultPath: '/writing/result?essay_id=essay-w-1',
      }),
      {
        ...makeRow({ itemId: 'w-2', title: 'Blocked Essay', skill: 'writing' }),
        assignment: {
          id: nextAssignmentUuid,
          cohort_id: 'cls-1',
          title: 'Blocked Essay',
          skill: 'writing',
          due_at: null,
          content_config: {},
        },
      },
    ]));
    const api = (window as any).api;
    api.postWith = vi.fn(async () => ({ renderer_affinity: 'next' }));
    const baseGetWith = api.getWith;
    api.getWith = vi.fn(async (path: string) => {
      if (path.endsWith('/entry')) {
        throw Object.assign(new Error('conflict'), { status: 409 });
      }
      return baseGetWith(path);
    });

    render(<WritingResultBehavior />);
    const nextBtn = await screen.findByRole('button', { name: 'Bài giao tiếp theo: Blocked Essay' });
    fireEvent.click(nextBtn);

    const err = await screen.findByRole('status');
    expect(err.textContent).toContain('Chưa thể mở lượt làm bài này.');
    expect(assignCalls).toEqual([]);
  });
});
