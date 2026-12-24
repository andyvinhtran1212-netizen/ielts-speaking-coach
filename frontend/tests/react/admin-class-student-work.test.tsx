// D-706 / ADMIN-STUDENT-WORK-OPEN-READING-LISTENING-1: a learner's submitted work opens from the class dialog.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { AdminClassStudentWork } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-student-work';
import { openArtifact } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-submissions';
import type { TallyStudent } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-submissions-types';

const originalWindowApi = Object.getOwnPropertyDescriptor(window, 'api');

afterEach(() => {
  cleanup();
  if (originalWindowApi) Object.defineProperty(window, 'api', originalWindowApi);
  else delete (window as { api?: unknown }).api;
});

async function open(items: Record<string, unknown>[]) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => ({
        student: { id: 'st-1', name: 'Lan', student_code: 'S01', activated: true },
        homework_stale: false,
        items: items.map((item, index) => ({ assignment_id: `a-${index}`, status: 'submitted', ...item })),
      })),
    },
  });
  render(
    <AdminClassStudentWork
      cohortId="lop 7"
      subject={{ student_id: 'st-1', user_id: 'u-1', name: 'Lan', student_code: 'S01' }}
      onClose={vi.fn()}
      onOpenAssignment={vi.fn()}
    />,
  );
  await screen.findByRole('heading', { name: 'Lan' });
  await screen.findByText('Chưa gồm bài Writing.');
  return (title: string) => within(screen.getByRole('heading', { name: title }).closest('article') as HTMLElement);
}

it.each([
  ['session', 'speaking', 'Nghe bài'],
  ['reading_attempt', 'reading', 'Xem bài làm'],
  ['listening_attempt', 'listening', 'Xem bài làm'],
  ['grammar_diagnostic', 'grammar', 'Xem hồ sơ Grammar'],
  ['grammar_lesson_attempt', 'course', 'Xem từng câu'],
])('%s opens the same page here and in the "Ai nộp" table', async (kind, skill, label) => {
  const row = await open([{ title: 'Bài đã nộp', skill, artifact_kind: kind, artifact_id: 'x/1' }]);
  const link = row('Bài đã nộp').getByRole('link', { name: label });
  expect(link.getAttribute('href')).toContain('x%2F1');
  expect(link.getAttribute('href')).toBe(openArtifact({ artifact_kind: kind, artifact_id: 'x/1' } as TallyStudent, 'lop 7'));
});

it('the "Ai nộp" table still opens a grammar lesson that is not finished', () => {
  const row = { artifact_kind: null, artifact_id: null, grammar_attempt_id: 'g/1' } as TallyStudent;
  expect(openArtifact(row)).toBe('/admin/grammar-lessons?attempt=g%2F1');
  expect(openArtifact({ ...row, grammar_attempt_id: null } as TallyStudent)).toBeNull();
});

it('a row without a link says whether the work was handed in', async () => {
  const row = await open([
    { title: 'Chưa làm', skill: 'reading', status: 'missing' },
    { title: 'Còn hạn', skill: 'listening', status: 'pending' },
    { title: 'Mất mã', skill: 'listening', status: 'late' },
    { title: 'Chưa mở tài khoản', skill: 'reading', status: 'no-account' },
  ]);
  expect(row('Chưa làm').getByText('Chưa nộp bài')).toBeTruthy();
  expect(row('Còn hạn').getByText('Chưa nộp bài')).toBeTruthy();
  expect(row('Mất mã').getByText('Đã nộp, chưa tìm thấy bài làm')).toBeTruthy();
  expect(row('Chưa mở tài khoản').getByText('Chưa có bài để mở')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});
