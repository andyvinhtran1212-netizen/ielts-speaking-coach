// Read and write one learner profile (`students`) from the learner profile
// page (mục 1093). The routes are the ones /admin/students already uses.
import type { Student } from '@/app/(authed-admin)/(students)/admin/students/admin-student-types';
import { deleteBrowserJsonAt, getBrowserJsonAt, patchBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import { archiveStudentPath, normalizeStudent } from '@/lib/admin-students-model.mjs';

const path = (id: string) => `/admin/students/${encodeURIComponent(id)}`;

/** The record as the server holds it. Throws when the answer is not that learner, so no form opens on blanks. */
export async function readStudentRecord(id: string): Promise<Student> {
  const student = normalizeStudent(await getBrowserJsonAt('/admin/students/{student_id}', path(id))) as Student | null;
  if (!student || student.id !== id) throw new Error('Máy chủ chưa trả đúng hồ sơ học viên.');
  return student;
}

export async function patchStudentRecord(id: string, body: Record<string, unknown>): Promise<void> {
  await patchBrowserJsonAt('/admin/students/{student_id}', path(id), body);
}

export async function archiveStudentRecord(id: string, options: { reason: string; deactivateAccount: boolean }): Promise<void> {
  await deleteBrowserJsonAt('/admin/students/{student_id}', archiveStudentPath(id, options));
}

export function restoreStudentRecord(id: string, reactivateAccount: boolean): Promise<unknown> {
  return postBrowserJsonAt('/admin/students/{student_id}/restore', `${path(id)}/restore`, { reactivate_account: reactivateAccount });
}
