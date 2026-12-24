import 'client-only';

import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetPath } from '@/lib/openapi-contract';

export type ClassLateNoteKind = 'reading' | 'listening' | 'speaking';
export type ClassLateNote = { late: boolean; due_at: string | null };

// The server part of item 929 adds this path to `types/api.d.ts`; until then it
// is typed here. Drop the two casts once that part is on staging.
const PATH = '/api/class/late-note' as unknown as ApiGetPath;

/** `noRedirect`: a side note must not send the learner to /login. */
export function getClassLateNote(kind: ClassLateNoteKind, attemptId: string, signal: AbortSignal): Promise<ClassLateNote | null> {
  return getBrowserJson(
    PATH, new URLSearchParams({ kind, attempt_id: attemptId }), signal, { noRedirect: true },
  ) as unknown as Promise<ClassLateNote | null>;
}
