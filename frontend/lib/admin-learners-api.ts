// Learner directory and roster actions for G09-T10.
import {
  deleteBrowserJsonAt,
  getBrowserJson,
  getBrowserJsonAt,
  patchBrowserJsonAt,
  postBrowserJsonAt,
  postBrowserJsonAtWith,
} from '@/lib/browser-api';
import type { ApiGetJson, ApiPostJson } from '@/lib/openapi-contract';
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

export type BulkAssignCohortOutcome = {
  assigned: number;
  backfilled?: number;
  backfill_failed?: boolean;
  backfill_partial?: boolean;
};

export async function assignLearnersToCohortOutcome(
  cohortId: string,
  studentIds: string[],
): Promise<BulkAssignCohortOutcome> {
  const body: components['schemas']['BulkAssignStudentsRequest'] = { student_ids: studentIds };
  const out = await postBrowserJsonAt('/admin/cohorts/{cohort_id}/students/bulk',
    `/admin/cohorts/${encodeURIComponent(cohortId)}/students/bulk`, body);
  if (typeof out === 'object' && out !== null && 'ok' in out && out.ok === true
      && 'cohort_id' in out && out.cohort_id === cohortId
      && 'assigned' in out && typeof out.assigned === 'number'
      && Number.isInteger(out.assigned) && out.assigned >= 0 && out.assigned <= studentIds.length) {
    const raw = out as Record<string, unknown>;
    return {
      assigned: out.assigned,
      backfilled: typeof raw.backfilled === 'number' ? raw.backfilled : undefined,
      backfill_failed: raw.backfill_failed === true,
      backfill_partial: raw.backfill_partial === true,
    };
  }
  throw new Error('Máy chủ chưa xác nhận việc gán lớp. Kiểm tra danh bạ trước khi thử lại.');
}

export async function assignLearnersToCohort(cohortId: string, studentIds: string[]): Promise<number> {
  const out = await assignLearnersToCohortOutcome(cohortId, studentIds);
  return out.assigned;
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

export type LearnerSpeakingProgress4wWire = ApiGetJson<'/admin/learners/{ref}/speaking-progress-4w'>;

export function getLearnerSpeakingProgress4w(ref: string, signal?: AbortSignal) {
  return getBrowserJsonAt(
    '/admin/learners/{ref}/speaking-progress-4w',
    `${refPath(ref)}/speaking-progress-4w`,
    signal,
  );
}

export type LearnerLogWire = ApiGetJson<'/admin/learners/{ref}/log'>;
export type LearnerLogItemWire = LearnerLogWire['items'][number];
export type LearnerLogSourceWire = LearnerLogItemWire['source'];

export function getLearnerLog(
  ref: string,
  params: { kind?: string; cursor?: string } = {},
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (params.kind) query.set('kind', params.kind);
  if (params.cursor) query.set('cursor', params.cursor);
  const qs = query.toString();
  return getBrowserJsonAt(
    '/admin/learners/{ref}/log',
    `${refPath(ref)}/log${qs ? `?${qs}` : ''}`,
    signal,
  );
}

export type LearnerAttemptsWire = ApiGetJson<'/admin/learners/{ref}/attempts'>;
export type LearnerAttemptItemWire = LearnerAttemptsWire['items'][number];
export type LearnerAttemptSkillWire = LearnerAttemptItemWire['skill'];
export type LearnerAttemptStateWire = LearnerAttemptItemWire['state'];

export function getLearnerAttempts(
  ref: string,
  params: { skill?: string; state?: string; cursor?: string } = {},
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (params.skill) query.set('skill', params.skill);
  if (params.state) query.set('state', params.state);
  if (params.cursor) query.set('cursor', params.cursor);
  const qs = query.toString();
  return getBrowserJsonAt(
    '/admin/learners/{ref}/attempts',
    `${refPath(ref)}/attempts${qs ? `?${qs}` : ''}`,
    signal,
  );
}

// Chi phí AI của học viên (ADMINIA-0074 FR-026; mục 426; D-463).
export type LearnerAiCostWire = ApiGetJson<'/admin/learners/{ref}/ai-cost'>;
export type AiCostWindowDays = LearnerAiCostWire['window_days'];

export function getLearnerAiCost(
  ref: string,
  windowDays: AiCostWindowDays = 30,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ window: String(windowDays) });
  return getBrowserJsonAt(
    '/admin/learners/{ref}/ai-cost',
    `${refPath(ref)}/ai-cost?${query.toString()}`,
    signal,
  );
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

// Ghi chú chăm sóc tab (ADMINIA-0074 FR-032; mục 425; mig 442).
export type CareNotesWire = ApiGetJson<'/admin/learners/{ref}/care-notes'>;
export type CareNoteWire = CareNotesWire['items'][number];
export type CareNoteInWire = components['schemas']['CareNoteIn'];
export type CareNotePatchWire = components['schemas']['CareNotePatch'];

export function getCareNotes(ref: string, signal?: AbortSignal) {
  return getBrowserJsonAt(
    '/admin/learners/{ref}/care-notes',
    `${refPath(ref)}/care-notes`,
    signal,
  );
}

export function addCareNote(ref: string, body: CareNoteInWire) {
  return postBrowserJsonAtWith(
    '/admin/learners/{ref}/care-notes',
    `${refPath(ref)}/care-notes`,
    body,
  );
}

export function patchCareNote(noteId: string, body: CareNotePatchWire) {
  return patchBrowserJsonAt(
    '/admin/care-notes/{note_id}',
    `/admin/care-notes/${encodeURIComponent(noteId)}`,
    body,
  );
}

export function deleteCareNote(noteId: string) {
  return deleteBrowserJsonAt(
    '/admin/care-notes/{note_id}',
    `/admin/care-notes/${encodeURIComponent(noteId)}`,
    undefined,
    { rejectUnauthorized: true },
  );
}
