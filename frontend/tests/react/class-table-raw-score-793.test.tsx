// Mục 793 · D-994 (Commit 1): end-to-end raw API -> normalizer -> rendered text
// for Listening raw_score counts in both class submissions tally and student work.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminClassStudentWork } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-student-work';
import { AdminClassSubmissions } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-submissions';

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const ASSIGNMENT = {
  id: 'asg-lis',
  title: 'Listening Mixed Practice',
  skill: 'listening' as const,
  status: 'published' as const,
  due_at: '2026-12-28T12:00:00+00:00',
  content_id: 'lis-1',
  content_config: {},
};

describe('CLASS-TABLE-NO-CORRECT-COUNT-1 (Mục 793 · D-994)', () => {
  it('renders raw_score counts end-to-end on AdminClassSubmissions', async () => {
    const get = vi.fn(async () => ({
      assignment: {
        id: 'asg-lis',
        title: 'Listening Mixed Practice',
        skill: 'listening',
        due_at: '2026-12-28T12:00:00+00:00',
      },
      sealed: false,
      homework_stale: false,
      sections_shape_unknown: false,
      writing_total: 0,
      students: [
        { student_id: 's-self', name: 'An Tự Đối Chiếu', status: 'submitted', score_mode: 'self_check_only', max_score: 0, raw_score: null, score: null },
        { student_id: 's-mixed', name: 'Bình Đề Lẫn', status: 'submitted', score_mode: 'mixed', max_score: 4, raw_score: 2, score: null },
        { student_id: 's-short', name: 'Chi Đề Ngắn', status: 'late', score_mode: 'scored', max_score: 10, raw_score: 8, score: null },
        { student_id: 's-band', name: 'Dũng Có Band', status: 'submitted', score_mode: 'scored', max_score: 40, raw_score: 30, score: 7.0 },
        { student_id: 's-band-zero', name: 'Đào Band Không', status: 'submitted', score_mode: 'scored', max_score: 40, raw_score: 0, score: 0 },
        { student_id: 's-zero', name: 'Em Điểm Không', status: 'submitted', score_mode: 'scored', max_score: 4, raw_score: 0, score: null },
        { student_id: 's-null', name: 'Giang Chưa Điểm', status: 'submitted', score_mode: 'scored', max_score: 4, raw_score: null, score: null },
        { student_id: 's-left', name: 'Hải Đã Rời', status: 'left', score_mode: 'mixed', max_score: 4, raw_score: 3, score: null },
        { student_id: 's-returned', name: 'Khanh Trả Làm Lại', status: 'pending', score_mode: 'mixed', max_score: 4, raw_score: 2, score: null },
      ],
      counts: { total: 9, submitted: 6, late: 1, missing: 0, no_account: 0, left: 1, flagged: 0 },
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    const { container } = render(
      <AdminClassSubmissions
        cohortId="co-1"
        assignment={ASSIGNMENT}
        memberNames={{}}
        memberUserIds={{}}
        memberNamesAvailable
        onBack={() => {}}
      />,
    );

    await screen.findByText('An Tự Đối Chiếu');
    const rowScore = (name: string) => {
      const article = screen.getByText(name).closest('article')!;
      return article.querySelector('.acs-score')?.textContent;
    };

    expect(rowScore('An Tự Đối Chiếu')).toBe('—');
    expect(rowScore('Bình Đề Lẫn')).toBe('2/4 câu đúng');
    expect(rowScore('Chi Đề Ngắn')).toBe('8/10 câu đúng');
    expect(rowScore('Dũng Có Band')).toBe('7.0');
    expect(rowScore('Đào Band Không')).toBe('0.0');
    expect(rowScore('Em Điểm Không')).toBe('0/4 câu đúng');
    expect(rowScore('Giang Chưa Điểm')).toBe('—');
    expect(rowScore('Hải Đã Rời')).toBe('—');
    expect(rowScore('Khanh Trả Làm Lại')).toBe('—');
    expect(container.textContent).not.toContain('30/40');
  });

  it('renders raw_score counts end-to-end on AdminClassStudentWork', async () => {
    const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
    proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => ({
          student: { id: 's1', name: 'Learner', activated: true },
          items: [
            { assignment_id: 'a-self', title: 'Đề tự đối chiếu', skill: 'listening', status: 'submitted', score: null, score_mode: 'self_check_only', max_score: 0, raw_score: null, self_check_count: 2 },
            { assignment_id: 'a-mixed', title: 'Đề lẫn', skill: 'listening', status: 'submitted', score: null, score_mode: 'mixed', max_score: 4, raw_score: 2, self_check_count: 1 },
            { assignment_id: 'a-short', title: 'Đề ngắn', skill: 'listening', status: 'late', score: null, score_mode: 'scored', max_score: 10, raw_score: 8, self_check_count: 0 },
            { assignment_id: 'a-band', title: 'Đề có band', skill: 'listening', status: 'submitted', score: 6.5, score_mode: 'scored', max_score: 40, raw_score: 27, self_check_count: 0 },
            { assignment_id: 'a-zero', title: 'Đề điểm 0', skill: 'listening', status: 'submitted', score: null, score_mode: 'scored', max_score: 4, raw_score: 0, self_check_count: 0 },
            { assignment_id: 'a-null', title: 'Đề raw_score null', skill: 'listening', status: 'submitted', score: null, score_mode: 'scored', max_score: 4, raw_score: null, self_check_count: 0 },
            { assignment_id: 'a-left', title: 'Đề đã rời lớp', skill: 'listening', status: 'left', score: null, score_mode: 'mixed', max_score: 4, raw_score: 3, self_check_count: 1 },
            { assignment_id: 'a-returned', title: 'Đề bị trả lại', skill: 'listening', status: 'pending', score: null, score_mode: 'mixed', max_score: 4, raw_score: 2, self_check_count: 1 },
          ],
        })),
      },
    });

    render(
      <AdminClassStudentWork
        cohortId="c1"
        subject={{ student_id: 's1', name: 'Learner', student_code: null, user_id: 'u1' }}
        onClose={() => {}}
        onOpenAssignment={() => {}}
      />,
    );

    const itemResult = async (title: string) => {
      const heading = await screen.findByRole('heading', { name: title });
      const article = heading.closest('article')!;
      return within(article).getByText((_t, el) => el?.tagName === 'STRONG' && Boolean(el.closest('.acw-result'))).textContent;
    };

    expect(await itemResult('Đề tự đối chiếu')).toBe('—');
    expect(await itemResult('Đề lẫn')).toBe('2/4 câu đúng');
    expect(await itemResult('Đề ngắn')).toBe('8/10 câu đúng');
    expect(await itemResult('Đề có band')).toBe('6.5');
    expect(await itemResult('Đề điểm 0')).toBe('0/4 câu đúng');
    expect(await itemResult('Đề raw_score null')).toBe('—');
    expect(await itemResult('Đề đã rời lớp')).toBe('—');
    expect(await itemResult('Đề bị trả lại')).toBe('—');
  });
});
