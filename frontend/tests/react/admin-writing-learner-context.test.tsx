import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-cur', from: 'queue' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'teacher@averlearning.test' }),
}));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

function buildEssayDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: 'essay-cur',
    status: 'graded',
    current_version: 1,
    task_type: 'task2',
    grading_tier: 'standard',
    sitting_id: null,
    blind_grading_active: false,
    essay_text: 'Current learner essay text.',
    student: {
      id: '11111111-2222-3333-4444-555555555555',
      student_code: 'HS-229',
      full_name: 'Nguyễn Văn Học',
    },
    feedback: {
      version: 1,
      overall_band_score: 6.5,
      feedback_json: {
        overallBandScore: 6.5,
        overallBandScoreSummary: 'Tổng quan bài đang chấm.',
        keyTakeaways: { strengths: ['s'], areasForImprovement: ['a'] },
        criteriaFeedback: {
          mainCriterion: { title: 'Task Response', explanation: 'x', feedback: 'y', bandScore: 6.5 },
          coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'x', feedback: 'y', bandScore: 6.5 },
          lexicalResource: { title: 'Lexical Resource', explanation: 'x', feedback: 'y', bandScore: 6.5 },
          grammaticalRange: { title: 'Grammatical Range', explanation: 'x', feedback: 'y', bandScore: 6.5 },
        },
        mistakeAnalysis: [],
        aiContentAnalysis: { likelihood: 5, explanation: 'Natural' },
        improvedEssay: 'Improved.',
      },
    },
    ...overrides,
  };
}

beforeEach(() => {
  params.set('essay_id', 'essay-cur');
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    value: {
      SECTION_KEYS: {
        overview: 'overallBandScoreSummary',
        criteria: 'criteriaFeedback',
        mistakes: 'mistakeAnalysis',
        rewrites: 'sentenceRewrites',
        improved: 'improvedEssay',
      },
      SECTION_RENDERERS: {
        overview: (v: unknown) => `<div>${String(v ?? '')}</div>`,
      },
      renderInstructorNote: () => '',
      emptyShape: (m: string) => `<div>${m}</div>`,
    },
  });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('WRITING-GRADE-LEARNER-CONTEXT-1 (#229 / D-252)', () => {
  it('stays closed with 0 attempts API calls initially, fetches 1x on open, excludes current essay, caps >=4 prior essays to 3, and shows raw repeated errors', async () => {
    const attemptsUrl = '/admin/learners/s-11111111-2222-3333-4444-555555555555/attempts?skill=writing';
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/writing/essays/essay-cur') return buildEssayDetail();
      if (url === attemptsUrl) {
        return {
          items: [
            { skill: 'writing', kind: 'essay', id: 'essay-cur', title: 'Writing Task 2', state: 'submitted', result_text: null, submitted_at: '2026-12-16T02:00:00Z', open_href: '/admin/writing/grade?essay_id=essay-cur' },
            { skill: 'writing', kind: 'essay', id: 'prev-1', title: 'Writing Task 2', state: 'done', result_text: 'Band 7.0', submitted_at: '2026-12-14T08:00:00Z', open_href: '/admin/writing/grade?essay_id=prev-1' },
            { skill: 'writing', kind: 'essay', id: 'prev-2', title: 'Writing Task 1 (Academic)', state: 'submitted', result_text: null, submitted_at: '2026-12-12T08:00:00Z', open_href: '/admin/writing/grade?essay_id=prev-2' },
            { skill: 'writing', kind: 'essay', id: 'prev-3', title: 'Writing Task 2', state: 'done', result_text: 'Band 6.0', submitted_at: '2026-12-10T08:00:00Z', open_href: '/admin/writing/grade?essay_id=prev-3' },
            { skill: 'writing', kind: 'essay', id: 'prev-4', title: 'Writing Task 1 (General)', state: 'done', result_text: 'Band 5.5', submitted_at: '2026-12-08T08:00:00Z', open_href: '/admin/writing/grade?essay_id=prev-4' },
          ],
          next_cursor: null,
          writing_repeated_errors: [
            { mistake_type: 'Subject-Verb Agreement', count: 3, criterion: 'Grammatical Range & Accuracy' },
          ],
          weak_grammar_groups: null,
          sources_failed: [],
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch: vi.fn(), post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Tổng quan bài đang chấm.');

    const details = document.getElementById('learner-writing-context') as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    // Closed: 0 calls to attempts endpoint, and never calls /students/{id}/summary.
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/admin/writing/essays/essay-cur');

    // Open for the first time -> 1 call to /admin/learners/s-{id}/attempts?skill=writing
    fireEvent.click(within(details).getByText('Bài trước của học viên này'));
    await waitFor(() => expect(get).toHaveBeenCalledWith(attemptsUrl));
    expect(get).toHaveBeenCalledTimes(2);

    const listItems = await within(details).findAllByRole('listitem');
    expect(listItems).toHaveLength(3);
    expect(within(listItems[0]).getByText('Band 7.0')).toBeTruthy();
    expect(within(listItems[1]).queryByText(/Band/)).toBeNull();
    expect(within(listItems[1]).getByText('Chờ trả bài')).toBeTruthy();
    expect(within(listItems[2]).getByText('Band 6.0')).toBeTruthy();
    expect(within(details).queryByText('Band 5.5')).toBeNull();

    const openLink = within(listItems[0]).getByRole('link', { name: /Mở bài/ });
    expect(openLink.getAttribute('href')).toBe('/admin/writing/grade?essay_id=prev-1');
    expect(openLink.getAttribute('target')).toBe('_blank');
    expect(openLink.getAttribute('rel')).toBe('noopener');

    // Repeated errors displayed raw with criterion, no Vietnamese mapping
    expect(within(details).getByText('Subject-Verb Agreement')).toBeTruthy();
    expect(within(details).getByText('Grammatical Range & Accuracy')).toBeTruthy();
    expect(within(details).getByText('×3')).toBeTruthy();

    // Profile link visible when liveHref resolves
    const profileLink = within(details).getByRole('link', { name: 'Mở hồ sơ học viên' });
    expect(profileLink.getAttribute('href')).toBe('/admin/learners/s-11111111-2222-3333-4444-555555555555');

    // Close and re-open -> 0 extra API calls
    fireEvent.click(within(details).getByText('Bài trước của học viên này'));
    fireEvent.click(within(details).getByText('Bài trước của học viên này'));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('renders first-essay message when 0 prior essays remain after excluding current essay', async () => {
    const attemptsUrl = '/admin/learners/s-11111111-2222-3333-4444-555555555555/attempts?skill=writing';
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/writing/essays/essay-cur') return buildEssayDetail();
      if (url === attemptsUrl) {
        return {
          items: [
            { skill: 'writing', kind: 'essay', id: 'essay-cur', title: 'Writing Task 2', state: 'submitted', result_text: null, submitted_at: '2026-12-16T02:00:00Z', open_href: '/admin/writing/grade?essay_id=essay-cur' },
          ],
          next_cursor: null,
          writing_repeated_errors: null,
          weak_grammar_groups: null,
          sources_failed: [],
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch: vi.fn(), post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Tổng quan bài đang chấm.');

    const details = document.getElementById('learner-writing-context')!;
    fireEvent.click(within(details).getByText('Bài trước của học viên này'));
    expect(await within(details).findByText('Đây là bài đầu tiên của học viên này.')).toBeTruthy();
  });

  it('renders 1 prior essay cleanly and hides profile link when liveHref returns null', async () => {
    const attemptsUrl = '/admin/learners/s-11111111-2222-3333-4444-555555555555/attempts?skill=writing';
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/writing/essays/essay-cur') return buildEssayDetail();
      if (url === attemptsUrl) {
        return {
          items: [
            { skill: 'writing', kind: 'essay', id: 'only-prev', title: 'Writing Task 1 (Academic)', state: 'done', result_text: 'Band 6.5', submitted_at: '2026-12-11T08:00:00Z', open_href: '/admin/writing/grade?essay_id=only-prev' },
          ],
          next_cursor: null,
          writing_repeated_errors: null,
          weak_grammar_groups: null,
          sources_failed: [],
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch: vi.fn(), post: vi.fn() } });

    render(<AdminWritingGradeBehavior resolveLiveHref={() => null} />);
    await screen.findByText('Tổng quan bài đang chấm.');

    const details = document.getElementById('learner-writing-context')!;
    fireEvent.click(within(details).getByText('Bài trước của học viên này'));
    const rows = await within(details).findAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText('Writing Task 1 (Academic)')).toBeTruthy();
    expect(within(rows[0]).getByText('Band 6.5')).toBeTruthy();
    expect(within(details).queryByRole('link', { name: 'Mở hồ sơ học viên' })).toBeNull();
  });

  it('shows non-blocking error + retry button when attempts request fails and succeeds on retry', async () => {
    const attemptsUrl = '/admin/learners/s-11111111-2222-3333-4444-555555555555/attempts?skill=writing';
    let attemptsCall = 0;
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/writing/essays/essay-cur') return buildEssayDetail();
      if (url === attemptsUrl) {
        attemptsCall += 1;
        if (attemptsCall === 1) throw new Error('Mất kết nối tạm thời');
        return {
          items: [
            { skill: 'writing', kind: 'essay', id: 'prev-after-retry', title: 'Writing Task 2', state: 'done', result_text: 'Band 7.5', submitted_at: '2026-12-13T08:00:00Z', open_href: '/admin/writing/grade?essay_id=prev-after-retry' },
          ],
          next_cursor: null,
          writing_repeated_errors: [],
          weak_grammar_groups: null,
          sources_failed: [],
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch: vi.fn(), post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Tổng quan bài đang chấm.');

    const details = document.getElementById('learner-writing-context')!;
    fireEvent.click(within(details).getByText('Bài trước của học viên này'));

    const alert = await within(details).findByRole('alert');
    expect(alert.textContent).toContain('Mất kết nối tạm thời');
    // Grading screen stays unblocked
    expect((screen.getByRole('button', { name: /Lưu & duyệt/ }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(within(details).getByRole('button', { name: 'Thử lại' }));
    expect(await within(details).findByText('Band 7.5')).toBeTruthy();
    expect(attemptsCall).toBe(2);
  });

  it('hides the entire block when blind_grading_active is true or sitting_id is non-null', async () => {
    const getBlind = vi.fn(async () => buildEssayDetail({ blind_grading_active: true }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getBlind, patch: vi.fn(), post: vi.fn() } });

    const first = render(<AdminWritingGradeBehavior />);
    await screen.findByLabelText('Chế độ chấm mù bài thi thử');
    expect(document.getElementById('learner-writing-context')).toBeNull();
    first.unmount();

    const getSitting = vi.fn(async () => buildEssayDetail({ blind_grading_active: false, sitting_id: 'sitting-123' }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getSitting, patch: vi.fn(), post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Tổng quan bài đang chấm.');
    expect(document.getElementById('learner-writing-context')).toBeNull();
  });

  it('excludes essays submitted after current essay when grading an older essay, and renders "Chưa có bài trước..." when only current + newer essays exist', async () => {
    const attemptsUrl = '/admin/learners/s-11111111-2222-3333-4444-555555555555/attempts?skill=writing';
    const getWithBeforeAndAfter = vi.fn(async (url: string) => {
      if (url === '/admin/writing/essays/essay-cur') {
        return buildEssayDetail({ created_at: '2026-12-09T08:00:00+00:00' });
      }
      if (url === attemptsUrl) {
        return {
          items: [
            {
              skill: 'writing',
              kind: 'essay',
              id: 'essay-after',
              title: 'Writing Task 2',
              state: 'done',
              result_text: 'Band 8.0',
              submitted_at: '2026-12-16T08:00:00.000000Z',
              open_href: '/admin/writing/grade?essay_id=essay-after',
            },
            {
              skill: 'writing',
              kind: 'essay',
              id: 'essay-cur',
              title: 'Writing Task 2',
              state: 'submitted',
              result_text: null,
              submitted_at: '2026-12-09T08:00:00.000000Z',
              open_href: '/admin/writing/grade?essay_id=essay-cur',
            },
            {
              skill: 'writing',
              kind: 'essay',
              id: 'essay-before',
              title: 'Writing Task 1 (Academic)',
              state: 'done',
              result_text: 'Band 6.0',
              submitted_at: '2026-12-02T08:00:00.000000Z',
              open_href: '/admin/writing/grade?essay_id=essay-before',
            },
          ],
          next_cursor: null,
          writing_repeated_errors: null,
          weak_grammar_groups: null,
          sources_failed: [],
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getWithBeforeAndAfter, patch: vi.fn(), post: vi.fn() } });

    const first = render(<AdminWritingGradeBehavior />);
    await screen.findByText('Tổng quan bài đang chấm.');

    const details1 = document.getElementById('learner-writing-context')!;
    fireEvent.click(within(details1).getByText('Bài trước của học viên này'));
    const rows = await within(details1).findAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText('Band 6.0')).toBeTruthy();
    expect(within(details1).queryByText('Band 8.0')).toBeNull();
    expect(within(details1).getByText('1 bài trước')).toBeTruthy();
    first.unmount();

    const getOnlyCurrentAndAfter = vi.fn(async (url: string) => {
      if (url === '/admin/writing/essays/essay-cur') {
        return buildEssayDetail({ created_at: '2026-12-09T08:00:00+00:00' });
      }
      if (url === attemptsUrl) {
        return {
          items: [
            {
              skill: 'writing',
              kind: 'essay',
              id: 'essay-after',
              title: 'Writing Task 2',
              state: 'done',
              result_text: 'Band 8.0',
              submitted_at: '2026-12-16T08:00:00.000000Z',
              open_href: '/admin/writing/grade?essay_id=essay-after',
            },
            {
              skill: 'writing',
              kind: 'essay',
              id: 'essay-cur',
              title: 'Writing Task 2',
              state: 'submitted',
              result_text: null,
              submitted_at: '2026-12-09T08:00:00.000000Z',
              open_href: '/admin/writing/grade?essay_id=essay-cur',
            },
          ],
          next_cursor: null,
          writing_repeated_errors: null,
          weak_grammar_groups: null,
          sources_failed: [],
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getOnlyCurrentAndAfter, patch: vi.fn(), post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Tổng quan bài đang chấm.');

    const details2 = document.getElementById('learner-writing-context')!;
    fireEvent.click(within(details2).getByText('Bài trước của học viên này'));
    expect(await within(details2).findByText('Chưa có bài trước thời điểm nộp bài này.')).toBeTruthy();
    expect(within(details2).queryByText('Đây là bài đầu tiên của học viên này.')).toBeNull();
    expect(within(details2).queryByText('Band 8.0')).toBeNull();
  });

  it('displays lower-bound 3/29+ count when paginated attempts return a non-null next_cursor', async () => {
    const attemptsUrl = '/admin/learners/s-11111111-2222-3333-4444-555555555555/attempts?skill=writing';
    const getPaginated = vi.fn(async (url: string) => {
      if (url === '/admin/writing/essays/essay-cur') {
        return buildEssayDetail({ created_at: '2026-12-30T10:00:00Z' });
      }
      if (url === attemptsUrl) {
        return {
          items: [
            {
              skill: 'writing',
              kind: 'essay',
              id: 'essay-cur',
              title: 'Writing Task 2',
              state: 'submitted',
              result_text: null,
              submitted_at: '2026-12-30T10:00:00Z',
              open_href: '/admin/writing/grade?essay_id=essay-cur',
            },
            ...Array.from({ length: 29 }, (_, idx) => {
              const day = String(29 - idx).padStart(2, '0');
              return {
                skill: 'writing',
                kind: 'essay',
                id: `prior-${idx + 1}`,
                title: 'Writing Task 2',
                state: 'done',
                result_text: 'Band 6.5',
                submitted_at: `2026-12-${day}T08:00:00Z`,
                open_href: `/admin/writing/grade?essay_id=prior-${idx + 1}`,
              };
            }),
          ],
          next_cursor: 'cursor-page-2',
          writing_repeated_errors: null,
          weak_grammar_groups: null,
          sources_failed: [],
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getPaginated, patch: vi.fn(), post: vi.fn() } });

    render(<AdminWritingGradeBehavior />);
    await screen.findByText('Tổng quan bài đang chấm.');

    const details = document.getElementById('learner-writing-context')!;
    fireEvent.click(within(details).getByText('Bài trước của học viên này'));
    expect(await within(details).findByText('3/29+ bài trước')).toBeTruthy();
    expect(within(details).getByText('Đang hiển thị 3/29+ bài trước trong 30 bài gần nhất.')).toBeTruthy();
    expect(within(details).getAllByRole('listitem')).toHaveLength(3);
  });
});
