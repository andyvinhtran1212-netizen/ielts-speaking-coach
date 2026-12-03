// Learner directory and roster actions for G09-T10.
import {
  deleteBrowserJsonAt,
  getBrowserJson,
  getBrowserJsonAt,
  patchBrowserJsonAt,
  postBrowserJsonAt,
  postBrowserJsonAtWith,
} from '@/lib/browser-api';
import type { ApiDeleteJson, ApiGetJson, ApiPatchJson, ApiPostJson } from '@/lib/openapi-contract';
import type { components } from '@/types/api';

export type LearnerDirectoryWire = ApiGetJson<'/admin/learners'>;
export type LearnerRowWire = LearnerDirectoryWire['items'][number];
export type LearnerSummaryOutWire = ApiGetJson<'/admin/learners/{ref}/summary'>;
/** The seven-field block itself (FR-034), without the read status. */
export type LearnerSummaryWire = Omit<LearnerSummaryOutWire, 'sources_failed'>;

export function getLearnerDirectory(query: URLSearchParams) {
  return getBrowserJson('/admin/learners', query);
}

export function getLearnerSummary(ref: string, signal?: AbortSignal) {
  return getBrowserJsonAt('/admin/learners/{ref}/summary',
    `/admin/learners/${encodeURIComponent(ref)}/summary`, signal);
}

export async function assignLearnersToCohort(cohortId: string, studentIds: string[]): Promise<number> {
  const body: components['schemas']['BulkAssignStudentsRequest'] = { student_ids: studentIds };
  const out = await postBrowserJsonAt('/admin/cohorts/{cohort_id}/students/bulk',
    `/admin/cohorts/${encodeURIComponent(cohortId)}/students/bulk`, body);
  if (typeof out === 'object' && out !== null && 'ok' in out && out.ok === true
      && 'cohort_id' in out && out.cohort_id === cohortId
      && 'assigned' in out && typeof out.assigned === 'number'
      && Number.isInteger(out.assigned) && out.assigned >= 0 && out.assigned <= studentIds.length) {
    return out.assigned;
  }
  throw new Error('Máy chủ chưa xác nhận việc gán lớp. Kiểm tra danh bạ trước khi thử lại.');
}

export async function createDirectoryLearner(body: components['schemas']['CreateStudentRequest']): Promise<void> {
  const out = await postBrowserJsonAtWith('/admin/students', '/admin/students', body);
  if (typeof out === 'object' && out !== null && 'id' in out && typeof out.id === 'string' && out.id.trim()
      && 'student_code' in out && out.student_code === body.student_code) {
    return;
  }
  throw new Error('Máy chủ chưa xác nhận việc tạo học viên. Kiểm tra danh bạ trước khi thử lại.');
}

export async function importDirectoryLearners(file: File): Promise<{ imported: number; errors: unknown[] }> {
  const form = new FormData();
  form.append('file', file);
  const out = await window.api.upload<ApiPostJson<'/admin/students/import'>>('/admin/students/import', form);
  if (typeof out === 'object' && out !== null && 'imported' in out && typeof out.imported === 'number'
      && Number.isInteger(out.imported) && out.imported >= 0
      && 'errors' in out && Array.isArray(out.errors)) {
    return { imported: out.imported, errors: out.errors };
  }
  throw new Error('Máy chủ chưa xác nhận việc nhập CSV. Kiểm tra danh bạ trước khi thử lại.');
}

// Learner profile (G09-T04 API; G09-T11a page).
export type LearnerDetailWire = ApiGetJson<'/admin/learners/{ref}'>;
export type LearnerOverviewWire = ApiGetJson<'/admin/learners/{ref}/overview'>;
export type LearnerGoalWire = NonNullable<LearnerOverviewWire['goal']>;
export type GoalSeenWire = {
  admin: { target_band: number | null; target_date: string | null };
  learner: { target_band: number | null; exam_date: string | null };
};

const refPath = (ref: string) => `/admin/learners/${encodeURIComponent(ref)}`;

export function getLearnerDetail(ref: string, signal?: AbortSignal) {
  return getBrowserJsonAt('/admin/learners/{ref}', refPath(ref), signal);
}

export function getLearnerOverview(ref: string, signal?: AbortSignal) {
  return getBrowserJsonAt('/admin/learners/{ref}/overview', `${refPath(ref)}/overview`, signal);
}

export function resolveLearnerGoal(ref: string, use: 'admin' | 'learner', seen: GoalSeenWire) {
  return postBrowserJsonAt('/admin/learners/{ref}/goal/resolve', `${refPath(ref)}/goal/resolve`, { use, seen });
}

// Khoá và quyền tab (G09-T11b): existing write routes only.
export function changeUserRole(userId: string, role: string) {
  return patchBrowserJsonAt('/admin/users/{user_id}/role', `/admin/users/${encodeURIComponent(userId)}/role`, { role });
}

export function removeFromCohort(cohortId: string, studentId: string) {
  return deleteBrowserJsonAt(
    '/admin/cohorts/{cohort_id}/students/{student_id}',
    `/admin/cohorts/${encodeURIComponent(cohortId)}/students/${encodeURIComponent(studentId)}`,
    undefined,
    { rejectUnauthorized: true },
  );
}

// Ghi chú chăm sóc (ADMINIA-0074 FR-032; G09-T11 / G09-T35).
export type CareNotesWire = ApiGetJson<'/admin/learners/{ref}/care-notes'>;
export type CareNoteWire = CareNotesWire['items'][number];
export type CareNoteInWire = components['schemas']['CareNoteIn'];
export type CareNotePatchWire = components['schemas']['CareNotePatch'];

function verifiedCareNote(out: unknown): CareNoteWire {
  if (typeof out === 'object' && out !== null && 'note' in out) {
    const note = (out as { note?: unknown }).note;
    if (
      typeof note === 'object'
      && note !== null
      && 'id' in note
      && typeof (note as { id?: unknown }).id === 'string'
      && (note as { id: string }).id.trim().length > 0
      && 'body' in note
      && typeof (note as { body?: unknown }).body === 'string'
    ) {
      return note as CareNoteWire;
    }
  }
  throw new Error('Máy chủ chưa xác nhận việc lưu ghi chú. Tải lại danh sách trước khi thử lại.');
}

export function getCareNotes(ref: string, signal?: AbortSignal): Promise<CareNotesWire> {
  return getBrowserJsonAt('/admin/learners/{ref}/care-notes', `${refPath(ref)}/care-notes`, signal, { rejectUnauthorized: true });
}

export async function createCareNote(ref: string, body: CareNoteInWire): Promise<CareNoteWire> {
  const out = await postBrowserJsonAtWith('/admin/learners/{ref}/care-notes', `${refPath(ref)}/care-notes`, body);
  return verifiedCareNote(out);
}

export async function updateCareNote(noteId: string, body: CareNotePatchWire): Promise<CareNoteWire> {
  const out: ApiPatchJson<'/admin/care-notes/{note_id}'> = await patchBrowserJsonAt(
    '/admin/care-notes/{note_id}',
    `/admin/care-notes/${encodeURIComponent(noteId)}`,
    body,
  );
  return verifiedCareNote(out);
}

export function deleteCareNote(noteId: string): Promise<ApiDeleteJson<'/admin/care-notes/{note_id}'>> {
  return deleteBrowserJsonAt(
    '/admin/care-notes/{note_id}',
    `/admin/care-notes/${encodeURIComponent(noteId)}`,
    undefined,
    { rejectUnauthorized: true },
  );
}
