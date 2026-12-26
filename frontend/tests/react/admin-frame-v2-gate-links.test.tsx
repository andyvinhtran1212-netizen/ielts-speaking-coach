import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';
import { ClassRepeatErrorsBlock } from '@/components/admin/class-repeat-errors-block';

// ADMIN-FRAME-V2-GATE-1 (D-310): /admin/learners/[ref] is a page of the new
// admin frame and 404s while ADMIN_FRAME_V2 is off, so the profile links on the
// Writing grading page and the class repeated-errors block must not point there
// with the flag off.
const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-cur', from: 'queue' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'teacher@averlearning.test' }),
}));

const SID = '11111111-2222-3333-4444-555555555555';
const ATTEMPTS = `/admin/learners/s-${SID}/attempts?skill=writing`;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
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
      SECTION_RENDERERS: { overview: (v: unknown) => `<div>${String(v ?? '')}</div>` },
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

function essayDetail(student: Record<string, unknown>) {
  return {
    id: 'essay-cur',
    status: 'graded',
    current_version: 1,
    task_type: 'task2',
    grading_tier: 'standard',
    sitting_id: null,
    blind_grading_active: false,
    essay_text: 'Current learner essay text.',
    student: { id: SID, ...student },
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
  };
}

async function openContext(student: Record<string, unknown>, ui: React.ReactElement) {
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/writing/essays/essay-cur') return essayDetail(student);
    if (url === ATTEMPTS) {
      return { items: [], next_cursor: null, writing_repeated_errors: null, weak_grammar_groups: null, sources_failed: [] };
    }
    throw new Error(`Unexpected GET ${url}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, patch: vi.fn(), post: vi.fn() } });
  render(ui);
  await screen.findByText('Tổng quan bài đang chấm.');
  const details = document.getElementById('learner-writing-context')!;
  fireEvent.click(within(details).getByText('Bài trước của học viên này'));
  await waitFor(() => expect(get).toHaveBeenCalledWith(ATTEMPTS));
  return details;
}

describe('Writing grading: profile link follows ADMIN_FRAME_V2', () => {
  it('flag on: links to the new profile page, as before', async () => {
    const details = await openContext({ full_name: 'Nguyễn Văn Học' }, <AdminWritingGradeBehavior frameV2 />);
    const link = within(details).getByRole('link', { name: 'Mở hồ sơ học viên' });
    expect(link.getAttribute('href')).toBe(`/admin/learners/s-${SID}`);
  });

  it('flag not passed: same as on (existing callers keep their behaviour)', async () => {
    const details = await openContext({ full_name: 'Nguyễn Văn Học' }, <AdminWritingGradeBehavior />);
    expect(within(details).getByRole('link', { name: 'Mở hồ sơ học viên' }).getAttribute('href'))
      .toBe(`/admin/learners/s-${SID}`);
  });

  it('flag off with a learner code: searches the old roster by the code, never by e-mail, never opens /admin/learners', async () => {
    const details = await openContext(
      { student_code: 'HV01', full_name: 'Nguyễn Văn Học', email: 'hoc@example.test' },
      <AdminWritingGradeBehavior frameV2={false} />,
    );
    const link = within(details).getByRole('link', { name: 'Mở hồ sơ học viên' });
    expect(link.getAttribute('href')).toBe('/admin/students?q=HV01');
    expect(document.querySelector('a[href^="/admin/learners/"]')).toBeNull();
  });

  it('flag off with a name but no code: searches the old roster by name, not by e-mail', async () => {
    const details = await openContext(
      { full_name: 'Nguyễn Văn Học', email: 'hoc@example.test' },
      <AdminWritingGradeBehavior frameV2={false} />,
    );
    expect(within(details).getByRole('link', { name: 'Mở hồ sơ học viên' }).getAttribute('href'))
      .toBe(`/admin/students?q=${encodeURIComponent('Nguyễn Văn Học')}`);
    expect(document.querySelector('a[href^="/admin/learners/"]')).toBeNull();
  });

  it('flag off with neither code nor name: no profile link at all', async () => {
    const details = await openContext({ email: 'hoc@example.test' }, <AdminWritingGradeBehavior frameV2={false} />);
    expect(within(details).queryByRole('link', { name: 'Mở hồ sơ học viên' })).toBeNull();
    expect(document.querySelector('a[href^="/admin/learners/"]')).toBeNull();
  });
});

const PAYLOAD = {
  cohort_id: 'c-1',
  window_days: 30,
  items: [{
    slug: 'articles',
    title: 'Mạo từ',
    category: 'grammar',
    grammar_href: null,
    student_count: 2,
    students: [
      { ref: 's-1', student_id: '1', name: 'Nguyễn Thị Lan', count: 3, of: 5 },
      { ref: 's-2', student_id: '2', name: '  ', count: 2, of: 5 },
    ],
  }],
};

function renderBlock(props: { frameV2?: boolean } = {}) {
  render(<ClassRepeatErrorsBlock payload={PAYLOAD} {...props} />);
  fireEvent.click(screen.getByRole('button', { name: /Mạo từ/ }));
  return screen.getAllByRole('listitem');
}

describe('Class repeated errors: profile link follows ADMIN_FRAME_V2', () => {
  it('flag on: "Mở hồ sơ" opens the new profile page', () => {
    const rows = renderBlock({ frameV2: true });
    expect(within(rows[0]).getByRole('link', { name: 'Mở hồ sơ' }).getAttribute('href')).toBe('/admin/learners/s-1');
  });

  it('flag not passed: same as on', () => {
    const rows = renderBlock();
    expect(within(rows[0]).getByRole('link', { name: 'Mở hồ sơ' }).getAttribute('href')).toBe('/admin/learners/s-1');
  });

  it('flag off: searches the old roster by the student name; a nameless student gets no link', () => {
    const rows = renderBlock({ frameV2: false });
    expect(within(rows[0]).getByRole('link', { name: 'Mở hồ sơ' }).getAttribute('href'))
      .toBe(`/admin/students?q=${encodeURIComponent('Nguyễn Thị Lan')}`);
    expect(within(rows[1]).queryByRole('link', { name: 'Mở hồ sơ' })).toBeNull();
    expect(document.querySelector('a[href^="/admin/learners/"]')).toBeNull();
  });
});
