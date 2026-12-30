// LISTENING-PROGRAMME-SUBMIT-LOST-REOPEN-1 (item 963): a note that this form's submit
// was sent, kept until its outcome is known, so reopening the form reads that attempt
// before a new one is created. Stored as an exam-room local copy: sign-out and another
// account signing in already remove those, and an expired one is dropped on read.
import { clearLocalCopy, readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { createProgrammeAnswerDraftStore, LISTENING_PRACTICE_SURFACE } from '@/lib/listening-programme-answer-queue.mjs';
import { safeLocalStorage } from './programme-form-room-store';

const SURFACE = 'listening-programme-submit';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 10_000;

export interface SubmitMark { attemptId: string; programmeId: string }
const scopeOf = (ownerKey: string, testId: string) => ({ surface: SURFACE, ownerKey, attemptKey: testId });

/** Written right before the submit is sent. Storage refused: the page works as without the note. */
export function rememberSubmit(ownerKey: string, testId: string, { attemptId, programmeId }: SubmitMark) {
  const now = Date.now();
  writeLocalCopy(safeLocalStorage(), {
    ...scopeOf(ownerKey, testId), now, expiresAt: now + MAX_AGE_MS,
    answers: { attemptId: { value: attemptId, baseValue: null }, programmeId: { value: programmeId, baseValue: null } },
  });
}

export function readSubmitMark(ownerKey: string, testId: string): SubmitMark | null {
  const answers = readLocalCopy(safeLocalStorage(), scopeOf(ownerKey, testId))?.answers;
  const attemptId = answers?.attemptId?.value;
  const programmeId = answers?.programmeId?.value;
  return typeof attemptId === 'string' && attemptId ? { attemptId, programmeId: typeof programmeId === 'string' ? programmeId : '' } : null;
}

/** Only the note of this attempt: another tab may have noted a newer one since. */
export function forgetSubmit(ownerKey: string, testId: string, attemptId: string) {
  if (readSubmitMark(ownerKey, testId)?.attemptId === attemptId) clearLocalCopy(safeLocalStorage(), scopeOf(ownerKey, testId));
}

/** The attempt was submitted: its answers on this device, with and without the room, are done with. */
export function dropAttemptCopies(ownerKey: string, attemptId: string) {
  const storage = safeLocalStorage();
  if (!storage) return;
  createProgrammeAnswerDraftStore(storage, attemptId).clear();
  clearLocalCopy(storage, { surface: LISTENING_PRACTICE_SURFACE, ownerKey, attemptKey: attemptId });
}

export type AttemptOutcome = 'submitted' | 'open' | 'closed' | 'unknown';
/** A reply without this attempt's id or a known status confirms nothing. */
export function attemptOutcome(reply: Record<string, unknown>, attemptId: string): AttemptOutcome {
  if (String(reply.attempt_id || '') !== attemptId) return 'unknown';
  return reply.status === 'submitted' ? 'submitted' : reply.status === 'in_progress' ? 'open' : reply.status === 'abandoned' ? 'closed' : 'unknown';
}

/**
 * One read of the noted attempt. A missing attempt (404) counts as closed; any other
 * failure, or no reply in ten seconds, is 'unknown'.
 */
export async function readNotedAttempt(attemptId: string, { signal, ...options }: { signal: AbortSignal; noRedirect?: boolean }): Promise<AttemptOutcome> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener('abort', stop);
  let timer: number | undefined;
  try {
    const reply = await Promise.race([
      window.api.getWith<unknown>(`/api/listening/tests/attempts/${encodeURIComponent(attemptId)}`, undefined, { ...options, signal: controller.signal }),
      new Promise<never>((_resolve, reject) => { timer = window.setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS); }),
    ]);
    return attemptOutcome(reply && typeof reply === 'object' ? reply as Record<string, unknown> : {}, attemptId);
  } catch (error) {
    return Number((error as { status?: unknown } | null)?.status) === 404 ? 'closed' : 'unknown';
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    controller.abort();
  }
}
