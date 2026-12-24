'use client';

// Data of "Bài viết của tôi" (552): both Writing lists, then the submissions
// this tab never got an answer for. Mounted once per account.
import { useCallback, useEffect, useRef, useState } from 'react';

import { getWithTimeout } from '@/lib/request-with-timeout.mjs';
import { isWritingUnassignedProfileError } from '@/lib/writing-empty-profile.mjs';
import type { WritingEssay } from '@/lib/writing-essay-list.mjs';
import { settleSubmittedLocalDraft } from '@/lib/writing-local-draft.mjs';
import { releaseRefusedReceipt } from '@/lib/writing-submit-conflict.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

export interface WritingAssignment {
  id: string;
  status: string;
  class_archived?: boolean;
  archive_finish_allowed?: boolean;
  name?: string | null;
  writing_prompts?: { title?: string | null } | null;
}

type Receipt = { account: string; assignmentId: string; requestId: string; essayText: string };
type ReceiptStore = {
  list: (accountId: string) => Receipt[];
  read: (accountId: string, assignmentId: string) => Receipt | null;
  remove: (accountId: string, assignmentId: string) => void;
  normalizeAck: (raw: unknown, assignmentId: string) => { isFlagged: boolean; message: string } | null;
};

export type EssaysPhase =
  | { kind: 'loading' }
  | { kind: 'unassigned' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; essays: WritingEssay[] };

export interface Reconciled {
  /** What the server said about the submissions this tab was unsure of. */
  outcome: 'confirmed' | 'superseded' | null;
  /** Words of a superseded submission were moved to the retained-drafts block. */
  textKept: boolean;
  /** Why the server will not grade some of the confirmed ones, each reason once. */
  notGraded: string[];
  /** Still unanswered: the learner opens each one again to check or resend. */
  unanswered: string[];
}

const LOAD_FAILED = 'Kiểm tra kết nối mạng rồi thử lại.';

export function receiptStore(): ReceiptStore | null {
  const store = (window as { WritingSubmitReceipt?: ReceiptStore }).WritingSubmitReceipt;
  return typeof store?.list === 'function' ? store : null;
}

export function tabStorage(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

function statusOf(error: unknown): number | null {
  const status = Number((error as { status?: unknown } | null)?.status);
  return Number.isFinite(status) && status > 0 ? status : null;
}

function failure(error: unknown): EssaysPhase {
  if (isWritingUnassignedProfileError(error)) return { kind: 'unassigned' };
  const { message, timeout } = (error ?? {}) as { message?: unknown; timeout?: boolean };
  // Only a 403 (an archived profile) and our own time limit carry words meant for the learner.
  const readable = typeof message === 'string' && message.trim() && (timeout || statusOf(error) === 403);
  return { kind: 'error', message: readable ? String(message).trim() : LOAD_FAILED };
}

/** Asks about each unanswered submission in turn; stops as soon as the page has gone. */
async function reconcile(accountId: string, store: ReceiptStore, alive: () => boolean): Promise<Reconciled> {
  let outcome: Reconciled['outcome'] = null;
  let textKept = false;
  const notGraded = new Set<string>();
  const unanswered: string[] = [];
  for (const receipt of store.list(accountId)) {
    if (!alive()) break;
    const { assignmentId, requestId, essayText } = receipt;
    try {
      const raw = await getWithTimeout(
        window.api,
        `/api/writing/my-assignments/${encodeURIComponent(assignmentId)}/submission?request_id=${encodeURIComponent(requestId)}`,
      );
      if (!alive()) break;
      const ack = store.normalizeAck(raw, assignmentId);
      if (!ack) throw new Error('Biên nhận nộp bài không khớp bài được giao.');
      settleSubmittedLocalDraft(tabStorage(), accountId, assignmentId, essayText);
      store.remove(accountId, assignmentId);
      outcome = 'confirmed';
      if (ack.isFlagged) notGraded.add(ack.message || 'Bài đã nộp nhưng không được chấm.');
    } catch (error) {
      if (!alive()) break;
      if (statusOf(error) === 409) {
        // Handed in from another tab under another request.
        if (releaseRefusedReceipt({ storage: tabStorage(), receipts: store, accountId, assignmentId }) === 'kept') textKept = true;
        outcome ??= 'superseded';
      } else {
        unanswered.push(assignmentId);
      }
    }
  }
  return { outcome, textKept, notGraded: [...notGraded], unanswered };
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
    const result = store ? await reconcile(accountId, store, alive) : { outcome: null, textKept: false, notGraded: [], unanswered: [] };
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
