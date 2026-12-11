import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openAssignmentMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/lib/class-assignment-open', () => ({
  openClassAssignment: openAssignmentMock,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-class-1' } }),
}));

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { ResultView as ListeningResultView } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ResultView as ReadingResultView } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';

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

function makeAssignmentRow(opts: {
  itemId: string;
  title: string;
  skill: 'listening' | 'reading' | 'speaking' | 'writing';
  dueAt?: string | null;
  submittedAt?: string | null;
  resultPath?: string | null;
}) {
  return {
    item_id: opts.itemId,
    state: opts.submittedAt ? 'submitted' : 'assigned',
    submitted_at: opts.submittedAt ?? null,
    score: null,
    passed_at: null,
    writing_expected: opts.skill === 'writing' ? true : null,
    is_late: false,
    is_missing: false,
    review_state: null,
    band: null,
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

function makeListeningPayload(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'att-lst-1',
    test_id: 'LST-1',
    title: 'Listening Assignment',
    status: 'submitted',
    preview: false,
    score: 3,
    max_score: 4,
    band_estimate: 6.5,
    audio_url: '',
    audio_duration: 0,
    sections: [{ section_num: 1, title: 'Part 1', transcript: 'Speaker: hello.' }],
    review: [
      { q_num: 1, correct: true, user_answer: 'A', expected: 'A', section: '1', solution: { why_correct: 'Ok' } },
    ],
    ...overrides,
  };
}

function makeReadingPayload(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'att-rd-1',
    test_id: 'RD-1',
    title: 'Reading Assignment',
    status: 'submitted',
    preview: false,
    self_practice_eligible: false,
    score: 3,
    max_score: 4,
    band_estimate: 6.5,
    skill_breakdown: {},
    passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Body.' }],
    review: [
      { q_num: 1, passage_order: 1, correct: true, user_answer: 'A', expected: 'A', prompt: 'Q1' },
    ],
    ...overrides,
  };
}

let getWith: ReturnType<typeof vi.fn>;

beforeEach(() => {
  openAssignmentMock.mockReset();
  getWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('CLASS-REVIEW-NEXT-1 Listening & Reading class assignment next-step block', () => {
  it('(c) excludes the current assignment by itemId/attemptId, opens the next assignment via openClassAssignment, and hides library retry/next', async () => {
    window.history.replaceState(null, '', '/listening/review?attempt_id=att-lst-1&from=my-class&class_item=item-current');
    const currentRow = makeAssignmentRow({
      itemId: 'item-current',
      title: 'Listening hiện tại',
      skill: 'listening',
      dueAt: '2026-12-10T00:00:00Z',
      resultPath: '/listening/review?attempt_id=att-lst-1&from=my-class',
    });
    const nextRow = makeAssignmentRow({
      itemId: 'item-next-lst',
      title: 'Listening Tuần 2',
      skill: 'listening',
      dueAt: '2026-12-12T00:00:00Z',
    });
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return makeListeningPayload();
      if (path === '/api/class/me') return makeClassResponse([currentRow, nextRow]);
      return { items: [] };
    });

    render(<ListeningReviewWorkspace />);
    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    const nextBtn = await within(nextSection).findByRole('button', { name: 'Bài giao tiếp theo: Listening Tuần 2' });
    expect(within(nextSection).queryByText('Listening hiện tại')).toBeNull();
    expect(within(nextSection).queryByRole('link', { name: /Đề tiếp:/ })).toBeNull();
    expect(within(nextSection).queryByRole('link', { name: 'Làm lại đề' })).toBeNull();
    expect(within(nextSection).getByRole('link', { name: 'Về Lớp học của tôi' }).getAttribute('href')).toBe('/course/assigned');

    fireEvent.click(nextBtn);
    await waitFor(() => expect(openAssignmentMock).toHaveBeenCalledTimes(1));
    expect(openAssignmentMock.mock.calls[0][0]).toMatchObject({ itemId: 'item-next-lst' });
    expect(getWith.mock.calls.filter(([p]) => p === '/api/class/me')).toHaveLength(1);
  });

  it('(c)+(a) excludes current Reading assignment by itemId (and submitted rows) and shows only back-to-class when none remain', async () => {
    window.history.replaceState(null, '', '/reading/review?attempt_id=att-rd-1&from=my-class&class_item=item-rd-current');
    const currentByItem = makeAssignmentRow({
      itemId: 'item-rd-current',
      title: 'Reading đang chữa',
      skill: 'reading',
      dueAt: '2026-12-10T00:00:00Z',
    });
    const alreadySubmitted = makeAssignmentRow({
      itemId: 'item-rd-submitted',
      title: 'Reading đã nộp trước đó',
      skill: 'reading',
      dueAt: '2026-12-11T00:00:00Z',
      submittedAt: '2026-12-10T01:00:00Z',
    });
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return makeReadingPayload();
      if (path === '/api/class/me') return makeClassResponse([currentByItem, alreadySubmitted]);
      return {};
    });

    render(<ReadingReviewWorkspace />);
    const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await waitFor(() => expect(getWith.mock.calls.some(([p]) => p === '/api/class/me')).toBe(true));
    expect(within(nextSection).queryByRole('button', { name: /Bài giao tiếp theo/ })).toBeNull();
    expect(within(nextSection).queryByRole('link', { name: 'Làm lại bài này' })).toBeNull();
    expect(within(nextSection).getByRole('link', { name: 'Về Lớp học của tôi' }).getAttribute('href')).toBe('/course/assigned');
  });

  it('(a)+(b) handles empty, error, and degraded=["items"] / ["assignments"] silently by showing only back-to-class', async () => {
    // Reading with degraded=['assignments']
    window.history.replaceState(null, '', '/reading/review?attempt_id=att-rd-1&from=my-class');
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return makeReadingPayload();
      if (path === '/api/class/me') return makeClassResponse([], { degraded: ['assignments'] });
      return {};
    });
    render(<ReadingReviewWorkspace />);
    const rdNext = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await waitFor(() => expect(getWith.mock.calls.some(([p]) => p === '/api/class/me')).toBe(true));
    expect(within(rdNext).queryByRole('button', { name: /Bài giao tiếp theo/ })).toBeNull();
    expect(within(rdNext).queryByText(/hết bài|Không tải được/i)).toBeNull();
    expect(within(rdNext).getByRole('link', { name: 'Về Lớp học của tôi' }).getAttribute('href')).toBe('/course/assigned');

    cleanup();
    getWith.mockReset();

    // Listening with /api/class/me rejecting
    window.history.replaceState(null, '', '/listening/review?attempt_id=att-lst-1&from=my-class');
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return makeListeningPayload();
      if (path === '/api/class/me') throw new Error('network error');
      return { items: [] };
    });
    render(<ListeningReviewWorkspace />);
    const lrNext = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await waitFor(() => expect(getWith.mock.calls.some(([p]) => p === '/api/class/me')).toBe(true));
    expect(within(lrNext).queryByRole('button', { name: /Bài giao tiếp theo/ })).toBeNull();
    expect(within(lrNext).queryByText(/hết bài|Không tải được/i)).toBeNull();
    expect(within(lrNext).getByRole('link', { name: 'Về Lớp học của tôi' }).getAttribute('href')).toBe('/course/assigned');
  });

  it('(d) keeps standard library next steps without calling /api/class/me when from=my-class is absent, and shows Reading next assignment when remaining', async () => {
    // Non-my-class Listening keeps standard block and never calls /api/class/me
    window.history.replaceState(null, '', '/listening/review?attempt_id=att-lst-1&from=full');
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return makeListeningPayload();
      if (path.startsWith('/api/listening/tests')) {
        return {
          items: [
            { id: 'lst-uuid-1', test_id: 'LST-1', title: 'Listening 1', test_type: 'full' },
            { id: 'lst-uuid-2', test_id: 'LST-2', title: 'Listening 2', test_type: 'full' },
          ],
        };
      }
      return { items: [] };
    });
    render(<ListeningReviewWorkspace />);
    const lrNext = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await within(lrNext).findByRole('link', { name: 'Đề tiếp: Listening 2' });
    expect(within(lrNext).queryByRole('button', { name: /Bài giao tiếp theo/ })).toBeNull();
    expect(getWith.mock.calls.some(([p]) => p === '/api/class/me')).toBe(false);

    cleanup();
    getWith.mockReset();

    // Reading with from=my-class and remaining Reading assignment opens it cleanly
    window.history.replaceState(null, '', '/reading/review?attempt_id=att-rd-1&from=my-class&class_item=item-rd-done');
    const nextRdRow = makeAssignmentRow({
      itemId: 'item-next-rd',
      title: 'Reading Tuần 3',
      skill: 'reading',
      dueAt: '2026-12-14T00:00:00Z',
    });
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return makeReadingPayload();
      if (path === '/api/class/me') return makeClassResponse([nextRdRow]);
      return {};
    });
    render(<ReadingReviewWorkspace />);
    const rdNext = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    const rdBtn = await within(rdNext).findByRole('button', { name: 'Bài giao tiếp theo: Reading Tuần 3' });
    fireEvent.click(rdBtn);
    await waitFor(() => expect(openAssignmentMock).toHaveBeenCalledTimes(1));
    expect(openAssignmentMock.mock.calls[0][0]).toMatchObject({ itemId: 'item-next-rd' });
  });

  it('(e) preserves from=my-class and class_item from Listening and Reading player Xem lai dap an links to exclude reviewed item without backend class_assignment_item_id', async () => {
    const doneLstRow = makeAssignmentRow({
      itemId: 'item-lst-done',
      title: 'Listening vừa nộp',
      skill: 'listening',
      dueAt: '2026-12-15T00:00:00Z',
    });
    const nextLstRow = makeAssignmentRow({
      itemId: 'item-next-lst',
      title: 'Listening Tuần 4',
      skill: 'listening',
      dueAt: '2026-12-16T00:00:00Z',
    });
    const doneRdRow = makeAssignmentRow({
      itemId: 'item-rd-done',
      title: 'Reading vừa nộp',
      skill: 'reading',
      dueAt: '2026-12-15T12:00:00Z',
    });
    const nextRdRow = makeAssignmentRow({
      itemId: 'item-next-rd',
      title: 'Reading Tuần 4',
      skill: 'reading',
      dueAt: '2026-12-17T00:00:00Z',
    });
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/listening/') && path.includes('/review')) return makeListeningPayload();
      if (path.includes('/reading/') && path.includes('/review')) return makeReadingPayload();
      if (path === '/api/class/me') return makeClassResponse([doneLstRow, nextLstRow, doneRdRow, nextRdRow]);
      return { items: [] };
    });

    // 1. Listening player ResultView opened via class_item without explicit from=my-class
    render(
      <ListeningResultView
        result={{ score: 3, max_score: 4, band_estimate: 6.5, per_question: [] }}
        attempt={{ attempt_id: 'att-lst-1', test_id: 'LST-1' } as any}
        test={{ id: 'LST-1', title: 'Listening Assignment', test_type: 'full', audio_url: '', sections: [] } as any}
        from={null}
        sittingId={null}
        classItem="item-lst-done"
      />,
    );
    const lstReviewHref = screen.getByRole('link', { name: /Xem lại đáp án/ }).getAttribute('href');
    expect(lstReviewHref).toBe('/listening/review?attempt_id=att-lst-1&from=my-class&class_item=item-lst-done');
    cleanup();

    // Navigating directly from that generated href mounts ListeningReviewWorkspace and excludes item-lst-done
    window.history.replaceState(null, '', lstReviewHref!);
    render(<ListeningReviewWorkspace />);
    const lrNext = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await within(lrNext).findByRole('button', { name: 'Bài giao tiếp theo: Listening Tuần 4' });
    expect(within(lrNext).queryByText(/Listening vừa nộp/)).toBeNull();
    expect(within(lrNext).getByRole('link', { name: 'Về Lớp học của tôi' }).getAttribute('href')).toBe('/course/assigned');
    cleanup();

    // 2. Reading player ResultView opened via class_item without explicit from=my-class
    render(
      <ReadingResultView
        result={{ score: 3, max_score: 4, band_estimate: 6.5, per_question: [] }}
        title="Reading Assignment"
        attemptId="att-rd-1"
        anonId={null}
        from={null}
        sittingId={null}
        testId="RD-1"
        testType="full"
        classItem="item-rd-done"
      />,
    );
    const rdReviewHref = screen.getByRole('link', { name: /Xem lại đáp án/ }).getAttribute('href');
    expect(rdReviewHref).toBe('/reading/review?attempt_id=att-rd-1&from=my-class&class_item=item-rd-done');
    cleanup();

    window.history.replaceState(null, '', rdReviewHref!);
    render(<ReadingReviewWorkspace />);
    const rdNext = await screen.findByRole('region', { name: 'Làm gì tiếp' });
    await within(rdNext).findByRole('button', { name: 'Bài giao tiếp theo: Reading Tuần 4' });
    expect(within(rdNext).queryByText(/Reading vừa nộp/)).toBeNull();
    expect(within(rdNext).getByRole('link', { name: 'Về Lớp học của tôi' }).getAttribute('href')).toBe('/course/assigned');
  });

  it('(f) preserves valid from (mock/mini/full) and falls back invalid from to my-class when classItem is present in ResultView', () => {
    const lstCases = [
      { from: 'bogus', sittingId: null, expected: '/listening/review?attempt_id=att-lst-1&from=my-class&class_item=ci-1' },
      { from: 'mock', sittingId: 'sit-1', expected: '/listening/review?attempt_id=att-lst-1&from=mock&class_item=ci-1' },
      { from: 'mini', sittingId: null, expected: '/listening/review?attempt_id=att-lst-1&from=mini&class_item=ci-1' },
      { from: 'full', sittingId: null, expected: '/listening/review?attempt_id=att-lst-1&from=full&class_item=ci-1' },
    ];
    for (const c of lstCases) {
      render(
        <ListeningResultView
          result={{ score: 3, max_score: 4, band_estimate: 6.5, per_question: [] }}
          attempt={{ attempt_id: 'att-lst-1', test_id: 'LST-1' } as any}
          test={{ id: 'LST-1', title: 'Listening Assignment', test_type: 'full', audio_url: '', sections: [] } as any}
          from={c.from}
          sittingId={c.sittingId}
          classItem="ci-1"
        />,
      );
      expect(screen.getByRole('link', { name: /Xem lại đáp án/ }).getAttribute('href')).toBe(c.expected);
      cleanup();
    }

    const rdCases = [
      { from: 'bogus', anonId: null, sittingId: null, expected: '/reading/review?attempt_id=att-rd-1&from=my-class&class_item=ci-1' },
      { from: 'mini', anonId: 'anon-1', sittingId: 'sit-2', expected: '/reading/review?attempt_id=att-rd-1&anon=anon-1&from=mini&class_item=ci-1' },
      { from: 'mock', anonId: null, sittingId: 'sit-1', expected: '/reading/review?attempt_id=att-rd-1&from=mock&sitting=sit-1&class_item=ci-1' },
      { from: 'full', anonId: null, sittingId: null, expected: '/reading/review?attempt_id=att-rd-1&from=full&class_item=ci-1' },
    ];
    for (const c of rdCases) {
      render(
        <ReadingResultView
          result={{ score: 3, max_score: 4, band_estimate: 6.5, per_question: [] }}
          title="Reading Assignment"
          attemptId="att-rd-1"
          anonId={c.anonId}
          from={c.from}
          sittingId={c.sittingId}
          testId="RD-1"
          testType="full"
          classItem="ci-1"
        />,
      );
      expect(screen.getByRole('link', { name: /Xem lại đáp án/ }).getAttribute('href')).toBe(c.expected);
      cleanup();
    }
  });
});
