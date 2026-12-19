// ADMIN-FRAME-V2-GATE-1 (D-310): the way into one learner's profile for the
// admin screens that show a person (Writing grading, class repeated errors).
// `/admin/learners/[ref]` is a page of the new admin frame: it answers 404
// while ADMIN_FRAME_V2 is off, so with the flag off the link goes to the old
// roster search instead (`/admin/students?q=`), or is hidden when nothing is
// known to search by. That search matches `student_code` and `full_name` only
// (student_service.list_students), so the term is the learner code when the
// caller has it, else the full name. An e-mail would match nobody.

import { profileHref } from './admin-learners-model.mjs';
import { liveHref } from './admin-todo-model.mjs';

const clean = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * @param {{ ref?: string | null, code?: string | null, name?: string | null }} who
 *   `code` is students.student_code, `name` is students.full_name
 * @param {{ frameV2?: boolean }} [opts] the ADMIN_FRAME_V2 answer the server passed down
 * @returns {string | null}
 */
export function adminLearnerProfileHref({ ref, code, name } = {}, { frameV2 = true } = {}) {
  const cleanRef = clean(ref);
  if (frameV2 === true) return cleanRef ? liveHref(profileHref(cleanRef), { frameV2: true }) : null;
  const query = clean(code) ?? clean(name);
  return query ? `/admin/students?q=${encodeURIComponent(query)}` : null;
}
