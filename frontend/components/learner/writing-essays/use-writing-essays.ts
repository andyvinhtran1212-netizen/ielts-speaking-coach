'use client';

// Data of "Bài viết của tôi" (552): both Writing lists, then the submissions
// this tab never got an answer for. Mounted once per account.
import { useCallback, useEffect, useRef, useState } from 'react';

import { getWithTimeout } from '@/lib/request-with-timeout.mjs';
import { isWritingUnassignedProfileError } from '@/lib/writing-empty-profile.mjs';
import type { WritingEssay } from '@/lib/writing-essay-list.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { receiptStore, reconcileSubmissions, statusOf, type Reconciled } from './reconcile-submissions';

export interface WritingAssignment {
  id: string;
  status: string;
  class_archived?: boolean;
  archive_finish_allowed?: boolean;
  name?: string | null;
  writing_prompts?: { title?: string | null } | null;
}

export type EssaysPhase =
  | { kind: 'loading' }
  | { kind: 'unassigned' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; essays: WritingEssay[] };

const LOAD_FAILED = 'Kiểm tra kết nối mạng rồi thử lại.';

function failure(error: unknown): EssaysPhase {
  if (isWritingUnassignedProfileError(error)) return { kind: 'unassigned' };
  const { message, timeout } = (error ?? {}) as { message?: unknown; timeout?: boolean };
  // Only a 403 (an archived profile) and our own time limit carry words meant for the learner.
  const readable = typeof message === 'string' && message.trim() && (timeout || statusOf(error) === 403);
  return { kind: 'error', message: readable ? String(message).trim() : LOAD_FAILED };
}

export function useWritingEssays(accountId: string) {
  const [phase, setPhase] = useState<EssaysPhase>({ kind: 'loading' });
  // null: not known, so nothing may be said about which assignments are closed.
  const [assignments, setAssignments] = useState<WritingAssignment[] | null>(null);
  const [reconciled, setReconciled] = useState<Reconciled | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const run = ++latest.current;
    const alive = () => run === latest.current;

    const readLists = () => Promise.all([
      getWithTimeout<{ essays?: WritingEssay[] } | null>(window.api, '/api/writing/my-essays').then(
        (data) => {
          if (!alive()) return;
          setPhase(data ? { kind: 'ready', essays: data.essays ?? [] } : failure(null));
        },
        (error: unknown) => { if (alive()) setPhase(failure(error)); },
      ),
      getWithTimeout<{ assignments?: WritingAssignment[] } | null>(window.api, '/api/writing/my-assignments').then(
        (data) => { if (alive()) setAssignments(data ? data.assignments ?? [] : null); },
        () => { if (alive()) setAssignments(null); },
      ),
    ]);

    setPhase({ kind: 'loading' });
    setReconciled(null);
    const ready = await whenGlobalReady(() => typeof window.api?.get === 'function', 'window.api (bài viết của tôi)');
    if (!alive()) return;
    if (!ready) { setPhase(failure(null)); return; }
    await readLists();
    if (!alive()) return;

    await whenGlobalReady(() => receiptStore() !== null, 'WritingSubmitReceipt (bài viết của tôi)');
    const store = receiptStore();
    if (!alive()) return;
    const result = store ? await reconcileSubmissions(accountId, store, alive) : { outcome: null, textKept: false, notGraded: [], unanswered: [] };
    if (!alive()) return;
    // The lists on screen were read before the server settled these.
    if (result.outcome) await readLists();
    if (alive()) setReconciled(result);
  }, [accountId]);

  useEffect(() => {
    void load();
    return () => { latest.current += 1; };
  }, [load]);

  return { phase, assignments, reconciled, reload: load };
}
