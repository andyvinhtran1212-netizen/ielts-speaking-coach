// PUBLICSITE-0059 FR-018 (G05-T15; TrangLoi màn 8): the sign-in token ran out
// (a 401 that is NOT `session_displaced`: that case is ENROLL-0060 FR-052 and
// has its own notice). The shared transport announces it on `window`; a gate in
// the learner shell saves whatever the page is composing, then opens a dialog
// whose button signs in again and brings the learner back to the same page.

import { saveAllDrafts } from './auth/draft-savers.mjs';
import { sanitizeLearnerNext } from './safe-next.mjs';

export const SESSION_EXPIRED_EVENT = 'aver:session-expired';

// Draft savers are the SAME registry the displaced-session flow uses
// (lib/auth/draft-savers.mjs), so a page registers once and both flows keep its work.
export { registerDraftSaver } from './auth/draft-savers.mjs';

/**
 * Runs every registered saver (cut off at `timeoutMs`, errors swallowed).
 * Resolves with how many kept something, so the dialog only says "saved" when true.
 */
export function runDraftSavers(timeoutMs = 3000) {
  return saveAllDrafts(timeoutMs);
}

const ENGLISH_EXAM_ROUTES = new Set(['/reading/exam/session', '/listening/test/session', '/mock-exam']);

/** Exam pages are in English, so their dialog is too. */
export function isEnglishExamPath(pathname) {
  return typeof pathname === 'string' && ENGLISH_EXAM_ROUTES.has(pathname.replace(/\/$/, ''));
}

/** `/login?next=<this page>` for a same-site path; anything else (or a page that must not be a return target) is plain `/login`. */
export function loginUrlFor(pathname, search = '') {
  const next = sanitizeLearnerNext(`${pathname || '/'}${search || ''}`);
  return next ? `/login?next=${encodeURIComponent(next)}` : '/login';
}
