import 'client-only';

import { getBrowserJson } from '@/lib/browser-api';

export type ClassLateNoteKind = 'reading' | 'listening' | 'speaking';

/** `noRedirect`: a side note must not send the learner to /login. */
export function getClassLateNote(kind: ClassLateNoteKind, attemptId: string, signal: AbortSignal) {
  return getBrowserJson(
    '/api/class/late-note', new URLSearchParams({ kind, attempt_id: attemptId }), signal, { noRedirect: true },
  );
}
