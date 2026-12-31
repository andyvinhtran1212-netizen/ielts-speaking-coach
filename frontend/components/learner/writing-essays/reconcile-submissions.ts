// Submissions this tab sent without ever getting the answer: asks the server
// about each one, once. Never sends an essay again. Receipts live in
// sessionStorage, so only the tab that sent them can ask.
import { getWithTimeout } from '@/lib/request-with-timeout.mjs';
import { settleSubmittedLocalDraft } from '@/lib/writing-local-draft.mjs';
import { releaseRefusedReceipt } from '@/lib/writing-submit-conflict.mjs';

type Receipt = { account: string; assignmentId: string; requestId: string; essayText: string };
type ReceiptStore = {
  list: (accountId: string) => Receipt[];
  read: (accountId: string, assignmentId: string) => Receipt | null;
  remove: (accountId: string, assignmentId: string) => void;
  normalizeAck: (raw: unknown, assignmentId: string) => { isFlagged: boolean; message: string } | null;
};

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

export function receiptStore(): ReceiptStore | null {
  const store = (window as { WritingSubmitReceipt?: ReceiptStore }).WritingSubmitReceipt;
  return typeof store?.list === 'function' ? store : null;
}

export function tabStorage(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

export function statusOf(error: unknown): number | null {
  const status = Number((error as { status?: unknown } | null)?.status);
  return Number.isFinite(status) && status > 0 ? status : null;
}

/** Asks about each unanswered submission in turn; stops as soon as the page has gone. */
export async function reconcileSubmissions(accountId: string, store: ReceiptStore, alive: () => boolean): Promise<Reconciled> {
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
