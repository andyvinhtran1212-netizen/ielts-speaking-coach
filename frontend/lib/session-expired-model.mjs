// PUBLICSITE-0059 FR-018 (G05-T15; TrangLoi màn 8): the sign-in token ran out
// (a 401 that is NOT `session_displaced`: that case is ENROLL-0060 FR-052 and
// has its own notice). The shared transport announces it on `window`; a gate in
// the learner shell saves whatever the page is composing, then opens a dialog
// whose button signs in again and brings the learner back to the same page.

export const SESSION_EXPIRED_EVENT = 'aver:session-expired';

/** Draft savers pages register: each may return a promise; one failing never blocks the dialog. */
const savers = new Set();

/** @param {() => unknown} save @returns {() => void} unregister */
export function registerDraftSaver(save) {
  savers.add(save);
  return () => { savers.delete(save); };
}

/** Runs every registered saver, waits for them (at most `timeoutMs`), swallows their errors. */
export async function runDraftSavers(timeoutMs = 3000) {
  const runs = [...savers].map(async (save) => {
    try { await save(); } catch (_) { /* a failed draft save must not trap the learner */ }
  });
  await Promise.race([
    Promise.all(runs),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

const ENGLISH_EXAM_ROUTES = new Set(['/reading/exam/session', '/listening/test/session', '/mock-exam']);

/** Exam pages are in English, so their dialog is too. */
export function isEnglishExamPath(pathname) {
  return typeof pathname === 'string' && ENGLISH_EXAM_ROUTES.has(pathname.replace(/\/$/, ''));
}

/** `/login?next=<this page>` for a same-site path (never an absolute or protocol-relative URL). */
export function loginUrlFor(pathname, search = '') {
  const here = `${pathname || '/'}${search || ''}`;
  if (!here.startsWith('/') || here.startsWith('//') || here.startsWith('/\\')) return '/login';
  return `/login?next=${encodeURIComponent(here)}`;
}
