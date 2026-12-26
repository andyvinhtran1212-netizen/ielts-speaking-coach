// EXAMWRITE-0068 T002 (G08-T09): state and I/O of the Writing exam-room branch.
// writing-behavior.tsx forks to this once, when an assignment opens, behind
// examRoomEnabled('writing') (FR-001). The React room (writing-exam-room.tsx)
// only draws this snapshot. The requests, their order and the receipt contract
// are the ones the legacy editor sends today; what changes is the layer around
// them: one PATCH at a time (FR-007), a device copy (FR-008/009), 410 by status
// (FR-006) and `noRedirect` on every call (FR-011).
import { boundedExamSave, EXAM_READ_DEADLINE_MS } from '@/lib/exam-save-deadline.mjs';
import { registerDraftSaver } from '@/lib/auth/draft-savers.mjs';
import { coreOperationHeaders, coreOperationRequest } from '@/lib/core-operation-intent.mjs';
import { SLOW_RETRY_MS } from '@/lib/exam-slow-retry.mjs';
import { saveDraftRevision } from '@/lib/writing-draft-queue.mjs';
import {
  applyChoice, askAfterSubmit, countWords, decideRecovery, isUsableCopy, verifyLocalCopy,
  type RecoveryDecision,
} from '@/lib/writing-draft-recovery.mjs';
import {
  clockLabel, createSaveQueue, errorStatus, isExpiredError, readWritingCopy, recoverableWritingCopy, removeWritingCopy,
  submitOutcomeAfter, wordTargetFor, writeWritingCopy, wordsBucket,
} from '@/lib/writing-exam-room-model.mjs';
import {
  clearLocalDraft, keepLocalDraft, readLocalDraft, settleSubmittedLocalDraft,
} from '@/lib/writing-local-draft.mjs';
import { getWithTimeout } from '@/lib/request-with-timeout.mjs';
import { createOwnTextMemory } from '@/lib/writing-own-text-paste.mjs';
import { ungradedEssayWarning } from '@/lib/writing-short-essay.mjs';
import { writingStructureHints } from '@/lib/writing-structure-hints.mjs';
import {
  dropRejectedReceipt, EARLIER_SUBMIT_HOLDS_CREDIT, isArchivedClassError, refusedNotice, releaseRefusedReceipt,
  sameEssayText, writtenAfterSubmit,
} from '@/lib/writing-submit-conflict.mjs';

import { submitCreditNotice, type NoticeLink } from './writing-submit-credit-notice';

type Any = Record<string, any>;
const NO_REDIRECT = { noRedirect: true };
const PASTE_BLOCK_THRESHOLD = 200;
const PASTE_LOG_THRESHOLD = 50;
const COPY_COALESCE_MS = 1000;
const AUTOSAVE_MS = 3000;
const SYNC_MS = 30000;
/** After a time question the network or the server failed: a laptop often wakes before its connection does. */
const SYNC_RETRY_MS = 5000;
const SYNC_DEADLINE_MS = 8000;
const SUBMIT_RETRY_MS = 5000;
const ARCHIVED_CLASS = 'Lớp đã lưu trữ — bài này không nhận bài nộp mới. Bài và bản nháp của bạn vẫn được giữ.';

export type RoomSubmitOutcome = 'idle' | 'submitting' | 'confirmed' | 'unconfirmed' | 'unconfirmed_manual';
export type RoomSaveView = 'idle' | 'saving' | 'saved' | 'retrying' | 'failed';
export type RoomNotice = { kind: 'warning' | 'error' | 'success'; text: string; links?: NoticeLink[] } | null;
export type CloseResult =
  | { kind: 'closed' }
  | { kind: 'unsaved'; copyKept: boolean; lastSavedLabel: string | null };

export interface RoomSnapshot {
  phase: 'loading' | 'ready' | 'closed';
  assignmentId: string;
  ownerKey: string;
  readOnly: boolean;
  title: string;
  meta: string;
  promptTitle: string;
  promptText: string;
  promptImageUrl: string;
  promptImageFailed: boolean;
  instructions: string;
  taskType: string;
  target: number;
  text: string;
  timed: boolean;
  totalMinutes: number | null;
  remainingSeconds: number | null;
  locked: boolean;
  save: RoomSaveView;
  lastSavedAt: number | null;
  outcome: RoomSubmitOutcome;
  session: 'active' | 'expired';
  canWrite: boolean;
  recovery: Extract<RecoveryDecision, { action: 'ask' }> | null;
  notice: RoomNotice;
  online: boolean;
  allowSoftCheck: boolean;
}

/** What writing-behavior.tsx lends the room: the legacy open sequence and list refresh. */
export interface RoomHost {
  api: any;
  accountId: string;
  isDead(): boolean;
  /** Same request order as the legacy open; shows its own notice and resolves 'done' when nothing opens. */
  preflight(assignmentId: string): Promise<{ kind: 'ready'; data: Any; timer: Any | null } | { kind: 'archived'; data: Any } | { kind: 'done' }>;
  reconcile(receipt: Any): Promise<Any | null>;
  refreshLists(): Promise<void>;
  pageNotice(kind: 'success' | 'warning' | 'error', message: string): void;
  runSpellCheck(text: string): Promise<Any[]>;
  storage(): Storage | null;
  /** Where the old editor kept its unsaved copy (this tab only). */
  tabStorage?(): Storage | null;
  now?(): number;
  /** The new screen to go to when the learner leaves the room; null keeps the list under it. */
  returnHref?(): string | null;
}

const TASK_LABELS: Record<string, string> = {
  task1_academic: 'Task 1 (Academic)', task1_general: 'Task 1 (General)', task2: 'Task 2',
};

function pathFor(assignmentId: string, tail: string) {
  return '/api/writing/my-assignments/' + encodeURIComponent(assignmentId) + tail;
}

export function createWritingRoomController(host: RoomHost, assignmentId: string, onClosed: (byLearner: boolean) => void) {
  const now = () => (host.now ? host.now() : Date.now());
  let snap: RoomSnapshot = {
    phase: 'loading', assignmentId, ownerKey: host.accountId, readOnly: false, title: 'Làm bài', meta: '',
    promptTitle: '', promptText: '', promptImageUrl: '', promptImageFailed: false, instructions: '',
    taskType: '', target: 150, text: '', timed: false, totalMinutes: null, remainingSeconds: null,
    locked: false, save: 'idle', lastSavedAt: null, outcome: 'idle', session: 'active',
    canWrite: false, recovery: null, notice: null, online: typeof navigator === 'undefined' || navigator.onLine !== false,
    allowSoftCheck: false,
  };
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<RoomSnapshot>) => {
    snap = { ...snap, ...patch };
    listeners.forEach((fn) => fn());
  };
  const scope = { ownerKey: host.accountId, assignmentId };
  let text = '';
  const ownText = createOwnTextMemory();
  let closed = false;
  let expiring = false;
  let submitAfterChoice = false;
  let awaitingOnline = false;
  // The frame's one-tab guard (FR-013) grants the right a moment after mount; until then nothing is sent.
  let writeRight = false;
  let wantSave = false;
  let wantSubmit = false;
  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let submitRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let submitRetries = 0;
  let submitting = false;
  let nextSync = 0;
  let askServerTime: (() => void) | null = null;
  let baseSavedAt: string | null = null;
  // The server draft this text is written over: its `updated_at` exactly as sent, null when there is none.
  let draftRevision: string | null = null;
  let saves = 0;
  // This room put a copy in the tab slot, beside an unanswered submission (see keepTabCopy).
  let tabCopyKept = false;
  let leaving = false;
  const live = () => !closed && !host.isDead();

  const helper = () => (window as any).WritingSubmitReceipt;

  // ---- save queue (FR-007) ----------------------------------------------
  const queue = createSaveQueue({
    getText: () => text,
    slowRetryMs: SLOW_RETRY_MS,
    canSlowRetry: () => live() && writeRight && snap.session === 'active' && !submitting && !snap.locked
      && !snap.recovery && !snap.readOnly && snap.outcome !== 'confirmed',
    // `draft_changed`: only this save lost its turn. The assignment is still open, so it can be tried again.
    isFatal: (err) => (err as any)?.code !== 'draft_changed' && [401, 403, 409, 410].includes(errorStatus(err) ?? 0),
    send: async (value: string) => {
      if (!writeRight) throw Object.assign(new Error('read-only'), { status: 403 });
      const path = pathFor(assignmentId, '/draft');
      const turn = ++saves;
      const sentAt = now();
      // Success is the 2xx, as in the legacy editor: `acknowledged` only settles the correlation id.
      const reply: Any | null = await saveDraftRevision({
        text: value, base: draftRevision,
        patch: (body) => coreOperationRequest({
          accountId: host.accountId, method: 'PATCH', path, input: body,
          acknowledged: (r: any) => r?.assignment_id === assignmentId,
        }, (headers: Record<string, string>) => host.api.patchWith(path, body, headers, NO_REDIRECT)),
      });
      if (turn === saves && typeof reply?.updated_at === 'string') draftRevision = reply.updated_at;
      baseSavedAt = clockLabel(now());
      helper()?.draftSaved?.(host.accountId, assignmentId, value, sentAt);
    },
    onChange: (s) => {
      if (!live()) return;
      const save: RoomSaveView = s.phase === 'idle' ? (s.ackedAt != null ? 'saved' : 'idle') : s.phase;
      publish({ save, lastSavedAt: s.ackedAt ?? snap.lastSavedAt });
    },
    onAck: (acked) => {
      // FR-008: the copy goes only when the server acked exactly the text in the box.
      if (acked !== text) return;
      // An unanswered submission of another text may still land and make the server drop this draft: keep the copy.
      if (keepBesideEarlier()) return;
      keepTabCopy();
      removeWritingCopy(host.storage(), scope);
    },
    onFatal: (err) => {
      if (!live()) return;
      const status = errorStatus(err);
      if (status === 401) { markSessionExpired(); return; }
      if (isExpiredError(err)) { void expire(); return; }
      publish({ notice: { kind: 'error', text: status === 409
        ? 'Bài đã đổi trạng thái hoặc đã được nộp ở nơi khác. Tải lại trang để xem bản mới nhất.'
        : 'Chưa lưu được bản nháp. Bài của bạn vẫn còn trong ô viết; hãy thử lưu lại.' } });
    },
  });

  /** A save asked for before this tab may write waits for the grant instead of failing. */
  function requestSave() {
    if (!writeRight) { wantSave = true; return; }
    queue.request();
  }

  function markSessionExpired() {
    flushCopy();
    publish({ session: 'expired' });
  }

  // ---- device copy (FR-008) ---------------------------------------------
  function writeCopyNow(): boolean {
    keepTabCopy();
    return writeWritingCopy(host.storage(), {
      ...scope, text, baseText: queue.state.ackedText, baseSavedAt, now: now(),
    });
  }
  /** An earlier submission of other words has no answer yet: it may still be the one accepted. */
  function earlierUnanswered(): boolean {
    const pending = helper()?.read(host.accountId, assignmentId);
    return Boolean(pending) && !sameEssayText(pending.essayText, text);
  }
  /**
   * If that earlier submission lands, the server drops the draft and this room
   * can no longer open, so the room's own copy would be out of reach. The list
   * page shows the tab copy ("Bản viết dở"), so the words are kept there too.
   */
  function keepTabCopy() {
    const storage = host.tabStorage?.();
    // A page being left never writes again for an account whose copies were cleared at sign-out.
    if (leaving && !readLocalDraft(storage, host.accountId, assignmentId)) return;
    if (earlierUnanswered() && text.trim()) {
      tabCopyKept = keepLocalDraft(storage, { accountId: host.accountId, assignmentId, text, base: draftRevision, now: now() }) || tabCopyKept;
    } else if (tabCopyKept) {
      clearLocalDraft(storage, host.accountId, assignmentId);
      tabCopyKept = false;
    }
  }
  /** Both copies, even when the server has the same text; false when no earlier submission is open. */
  function keepBesideEarlier(): boolean {
    if (!earlierUnanswered()) return false;
    writeCopyNow();
    return true;
  }
  /** Writes at once and reads back; true only when the copy holds exactly the box (or the server does). */
  function flushCopy(): { kept: boolean; via: string } {
    if (copyTimer) { clearTimeout(copyTimer); copyTimer = null; }
    // Before the assignment is read the box is empty and the copy is the only trace: never touch it.
    if (snap.readOnly || snap.phase !== 'ready') return { kept: false, via: 'none' };
    if (queue.state.ackedText !== text) writeCopyNow();
    const result = verifyLocalCopy({
      inputText: text, ackedText: queue.state.ackedText,
      readBack: readWritingCopy(host.storage(), scope), scope: { ...scope, now: now() },
    });
    return result;
  }
  function scheduleCopy() {
    if (copyTimer) return;
    copyTimer = setTimeout(() => { copyTimer = null; if (live() && queue.state.ackedText !== text) writeCopyNow(); }, COPY_COALESCE_MS);
  }

  // ---- open (FR-009) ----------------------------------------------------
  function applyAssignment(data: Any, timerOverride: Any | null, readOnly: boolean) {
    const assignment = data.assignment || {};
    const prompt = assignment.writing_prompts || {};
    const draft = data.draft || {};
    draftRevision = draft.updated_at ?? null;
    const timer = timerOverride || data.timer || {};
    const imageUrl = prompt.prompt_image_url || '';
    const timed = Boolean(!readOnly && timer.is_timed && timer.time_limit_minutes);
    const created = assignment.created_at ? new Date(assignment.created_at) : null;
    const date = created && !Number.isNaN(created.getTime())
      ? created.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '';
    publish({
      readOnly,
      title: assignment.name || prompt.title || 'Làm bài',
      meta: (TASK_LABELS[prompt.task_type] || prompt.task_type || '—') + (date ? ' · ' + date : ''),
      promptTitle: prompt.title || '', promptText: prompt.prompt_text || '',
      promptImageUrl: imageUrl, promptImageFailed: !imageUrl && prompt.prompt_image_lookup_failed === true,
      instructions: assignment.instructions || '', taskType: prompt.task_type || '',
      target: wordTargetFor(prompt.task_type), allowSoftCheck: Boolean(assignment.allow_soft_check),
      timed, totalMinutes: timed ? Number(timer.time_limit_minutes) : null,
      remainingSeconds: timed && typeof timer.time_remaining_seconds === 'number' ? Math.max(0, timer.time_remaining_seconds) : null,
    });
    return { serverText: typeof draft.draft_text === 'string' ? draft.draft_text : '', serverSavedAt: draft.updated_at ?? null, timer };
  }

  const pendingReceipt = () => (snap.readOnly ? null : helper()?.read(host.accountId, assignmentId));
  /** With an unanswered submission the answer is its text ('receipt') or a question, never a silent pick. */
  function decideOpen(serverText: string, serverSavedAt: string | null): RecoveryDecision {
    const receipt = pendingReceipt();
    // After a refused resubmission the learner's newer words are the draft, not the receipt.
    const unanswered = Boolean(receipt) && !receipt.textReplaced;
    const copy = snap.readOnly ? null : recoverableWritingCopy({
      storage: host.storage(), tabStorage: host.tabStorage?.(), scope, serverText, serverUpdatedAt: serverSavedAt,
      now: now(), peek: unanswered,
    });
    let found = decideRecovery({ readOnly: snap.readOnly, serverText, serverSavedAt, copy, scope: { ...scope, now: now() } });
    // The server still has the draft of that submit: nothing was written elsewhere, whatever base the copy remembers.
    if (unanswered && found.action === 'ask' && receipt.baseText === serverText) {
      found = { action: 'use-local', text: found.local.text, upload: true, clearCopy: false, reason: 'server-unchanged' };
    }
    if (!unanswered || found.action === 'ask' || found.action === 'receipt') return found;
    const copySavedAt = isUsableCopy(copy, { ...scope, now: now() }) ? copy.savedAt ?? null : null;
    if (!writtenAfterSubmit({ receipt, found: found.text, copySavedAt, serverText })) return { action: 'receipt' };
    return askAfterSubmit({
      found: found.text, savedAt: found.action === 'use-local' ? copySavedAt : serverSavedAt,
      submitted: receipt.essayText, submittedAt: receipt.createdAt,
    });
  }

  async function open() {
    const result = await host.preflight(assignmentId);
    if (!live()) return;
    if (result.kind === 'done') { finish(false); return; }
    const readOnly = result.kind === 'archived';
    const { serverText, serverSavedAt, timer } = applyAssignment(result.data, result.kind === 'ready' ? result.timer : null, readOnly);
    const receipt = pendingReceipt();
    const decision = decideOpen(serverText, serverSavedAt);
    let start = serverText;
    let upload = false;
    let recovery: RoomSnapshot['recovery'] = null;
    if (decision.action === 'receipt') start = receipt.essayText;
    else if (decision.action === 'use-server') { if (decision.clearCopy) removeWritingCopy(host.storage(), scope); }
    else if (decision.action === 'use-local') { start = decision.text; upload = decision.upload; }
    else if (decision.action === 'ask') { recovery = decision; start = serverText; }
    text = start;
    // The server text read now is the base the copy compares against; a receipt or copy restores ABOVE it.
    queueBase(serverText);
    if (receipt && !recovery) keepBesideEarlier();
    publish({ phase: 'ready', text, recovery });
    if (readOnly) return;
    startTimerLoop(timer);
    if (timer.is_timed && timer.time_limit_minutes && timer.is_expired) { void expire(); return; }
    if (upload) requestSave();
  }

  function queueBase(serverText: string) {
    queue.setAcked(serverText);
  }

  // ---- timer (FR-003, FR-006) -------------------------------------------
  function startTimerLoop(timer: Any) {
    if (!(timer.is_timed && timer.time_limit_minutes) || typeof timer.time_remaining_seconds !== 'number') return;
    let remaining = Math.max(0, timer.time_remaining_seconds);
    nextSync = now() + SYNC_MS;
    let asking = false;
    askServerTime = () => {
      if (asking || remaining <= 0 || !live() || expiring || snap.session === 'expired') return;
      asking = true;
      void syncTimer().then(({ seconds, retrySoon }) => {
        asking = false;
        nextSync = now() + (retrySoon ? SYNC_RETRY_MS : SYNC_MS);
        if (seconds != null && Math.abs(seconds - remaining) > 10) { remaining = seconds; publish({ remainingSeconds: seconds }); }
      });
    };
    tickTimer = setInterval(() => {
      if (!live() || expiring) return;
      remaining = Math.max(0, remaining - 1);
      publish({ remainingSeconds: remaining });
      if (now() >= nextSync) askServerTime?.();
    }, 1000);
  }
  /** One question with its own deadline; an answer after it is dropped, `is_expired` included: the next one says it again. */
  async function syncTimer(): Promise<{ seconds: number | null; retrySoon: boolean }> {
    try {
      const fresh: Any = await getWithTimeout<Any>(host.api, pathFor(assignmentId, '/timer'), { timeoutMs: SYNC_DEADLINE_MS, requestOptions: NO_REDIRECT });
      if (!live()) return { seconds: null, retrySoon: false };
      if (fresh?.is_expired) { void expire(); return { seconds: 0, retrySoon: false }; }
      return { seconds: typeof fresh?.time_remaining_seconds === 'number' ? fresh.time_remaining_seconds : null, retrySoon: false };
    } catch (err) {
      const status = errorStatus(err);
      if (status === 401 && live()) markSessionExpired();
      return { seconds: null, retrySoon: status === null || status >= 500 };
    }
  }

  // ---- submit (FR-005, FR-006) -------------------------------------------
  async function expire() {
    if (expiring || closed || snap.readOnly) return;
    expiring = true;
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
    publish({ locked: true, remainingSeconds: 0 });
    // Two different texts and the learner has not chosen: nothing is submitted or deleted
    // until they pick one (the box stays), then the pick is submitted at once.
    if (snap.recovery) { submitAfterChoice = true; return; }
    await runSubmit(true);
  }

  async function runSubmit(auto: boolean) {
    if (!live() || submitting || snap.readOnly || snap.outcome === 'confirmed') return;
    // Two different texts wait for the learner's pick: no submit path may run (or clear the copy) before it.
    if (snap.recovery) { if (auto) submitAfterChoice = true; return; }
    // The auto-submit of an expired timer can arrive before the one-tab guard grants the right: it waits, never drops.
    if (!writeRight) { if (auto) wantSubmit = true; return; }
    if (!auto && !snap.online) return;
    submitting = true;
    if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
    const submitted = text;
    const earlier = helper().read(host.accountId, assignmentId);
    // The tab copy must hold what is submitted, or an older version would be listed as not handed in.
    if (tabCopyKept || earlier) keepTabCopy();
    const receipt = helper().begin(host.accountId, assignmentId, submitted, queue.state.ackedText ?? '');
    // The text changed after an unanswered submission: that one may still hold the last credit.
    const replacesEarlier = Boolean(earlier) && earlier.requestId !== receipt.requestId && !earlier.textReplaced;
    publish({ outcome: 'submitting', locked: true, notice: null });
    const finishWith = async (kind: 'success' | 'warning', message: string, closeRoom: boolean) => {
      settleSubmittedLocalDraft(host.tabStorage?.(), host.accountId, assignmentId, receipt.essayText);
      helper().remove(host.accountId, assignmentId);
      removeWritingCopy(host.storage(), scope);
      queue.stop();
      // Confirmed work is final: the countdown must not fire a second submit at zero.
      expiring = true;
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      host.pageNotice(kind, message);
      if (closeRoom) finish(true);
      // The frame already says a timed essay was submitted; a warning must be read here too, since closing may leave the page.
      else publish({ outcome: 'confirmed', save: 'idle', notice: snap.timed && kind === 'success' ? null : { kind, text: message } });
      await host.refreshLists();
    };
    const finishAcknowledged = (ack: Any, successText: string) => (ack.isFlagged
      ? finishWith('warning', (ack.message || 'Bài đã nộp nhưng không được chấm.') + ' Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.', !snap.timed)
      : finishWith('success', successText, closeOnSubmit()));
    try {
      const raw = await host.api.postWith(
        pathFor(assignmentId, '/submit'),
        { essay_text: receipt.essayText, request_id: receipt.requestId },
        coreOperationHeaders(receipt.requestId), NO_REDIRECT,
      );
      if (closed || host.isDead()) return;
      const ack = helper().normalizeAck(raw, assignmentId);
      if (!ack) throw new Error('Phản hồi nộp bài không khớp assignment.');
      submitting = false;
      await finishAcknowledged(ack, auto && snap.timed ? 'Bài của bạn đã được lưu và nộp.' : 'Đã gửi bài thành công! Giáo viên sẽ duyệt và trả bài trong 24–48 tiếng.');
    } catch (err) {
      submitting = false;
      if (closed || host.isDead()) return;
      let ack: Any | null = null;
      try { ack = await host.reconcile(receipt); } catch { /* ambiguous: stays unconfirmed */ }
      if (closed || host.isDead()) return;
      const status = errorStatus(err);
      // A manual submit that fails after the countdown hit zero is an auto-submit from now on (no unlock, retries continue).
      if (expiring) auto = true;
      if (ack) {
        await finishAcknowledged(ack, 'Đã đối chiếu: bài viết của bạn đã được nộp thành công.');
      } else if (auto && status === null && !snap.online) {
        // Offline: retries must not be spent while there is no network; one attempt runs when it returns.
        awaitingOnline = true;
        publish({ outcome: 'unconfirmed' });
      } else if (status === 409) {
        // Archived class: nothing was submitted, so the receipt stays, as when opening the assignment.
        const archived = isArchivedClassError(err);
        const outcome = releaseRefusedReceipt({
          storage: host.tabStorage?.(), receipts: helper(), accountId: host.accountId, assignmentId, text, keepReceipt: archived,
        });
        tabCopyKept = false;
        // The assignment may still be open: the room reads its own copy when it opens again.
        writeCopyNow();
        const message = archived
          ? (err as any).detail.message || ARCHIVED_CLASS
          : refusedNotice('Bài đã đổi trạng thái hoặc được nộp ở tab khác. Danh sách đã được đồng bộ lại.', outcome);
        if (outcome === 'failed') {
          // This browser could not keep the text: the box is its only place, so the room stays.
          publish({ outcome: auto ? 'unconfirmed_manual' : 'idle', locked: auto, notice: { kind: 'warning', text: message } });
        } else {
          host.pageNotice('warning', message);
          finish(true);
        }
        await host.refreshLists();
      } else if (status === 401) {
        markSessionExpired();
        scheduleSubmitRetry(auto, submitOutcomeAfter({ acknowledged: false, retries: submitRetries }));
      } else if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        dropRejectedReceipt(helper(), receipt, earlier);
        keepBesideEarlier();
        // D-324: credits and entitlement are told apart by error_code, not by the bare status.
        const credit = status === 402 && replacesEarlier
          ? { text: EARLIER_SUBMIT_HOLDS_CREDIT } : submitCreditNotice(err, status);
        const text402 = status === 402 ? 'Bạn đã hết lượt chấm. Bài và bản nháp của bạn vẫn được giữ.' : null;
        publish({
          outcome: auto ? 'unconfirmed_manual' : 'idle', locked: auto,
          notice: credit
            ? { kind: 'error', ...credit }
            : { kind: 'error', text: text402 ?? 'Chưa nộp được bài. Bài và bản nháp của bạn vẫn được giữ; hãy thử lại sau ít phút.' },
        });
        // The submit cancelled the autosave that was due; without a new keystroke nothing else would send this text.
        if (status === 402 && !auto && queue.isDirty()) requestSave();
      } else if (auto) {
        scheduleSubmitRetry(true, submitOutcomeAfter({ acknowledged: false, retries: submitRetries }));
      } else {
        publish({ outcome: 'idle', locked: false, notice: { kind: 'warning',
          text: 'Chưa nhận được xác nhận nộp bài. Nội dung đã được giữ lại; bạn có thể thử lại an toàn hoặc tải lại để đối chiếu.' } });
      }
    }
  }

  function scheduleSubmitRetry(auto: boolean, outcome: RoomSubmitOutcome) {
    if (!auto) { publish({ outcome: 'idle', locked: false }); return; }
    publish({ outcome });
    if (outcome !== 'unconfirmed') return;
    submitRetries += 1;
    if (submitRetryTimer) clearTimeout(submitRetryTimer);
    submitRetryTimer = setTimeout(() => { submitRetryTimer = null; if (live()) void runSubmit(true); }, SUBMIT_RETRY_MS);
  }

  // ---- public API -------------------------------------------------------
  /** `clearUrl`: the learner closed or the work ended (FR-010). A failed open keeps `assignment_id`, so a reload can recover (as the legacy editor does). */
  function finish(clearUrl: boolean, byLearner = false) {
    if (closed) return;
    closed = true;
    queue.stop();
    [autosaveTimer, copyTimer, submitRetryTimer].forEach((t) => { if (t) clearTimeout(t); });
    if (tickTimer) clearInterval(tickTimer);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onVisible);
    unregisterDraftSaver();
    try {
      const url = new URL(window.location.href);
      if (clearUrl && url.searchParams.has('assignment_id')) {
        url.searchParams.delete('assignment_id');
        window.history.replaceState(window.history.state, '', url.pathname + (url.search || '') + url.hash);
      }
    } catch { /* URL left as it was */ }
    publish({ phase: 'closed' });
    onClosed(byLearner);
  }

  /** With a new screen to go to, the list that would show the result is left behind: the room says it instead. */
  function closeOnSubmit() { return !snap.timed && !host.returnHref?.(); }

  const onOnline = () => {
    publish({ online: true });
    askServerTime?.();
    if (awaitingOnline && live() && !submitting && snap.outcome !== 'confirmed') { awaitingOnline = false; void runSubmit(true); return; }
    if (snap.outcome !== 'confirmed' && queue.isDirty() && writeRight) queue.retryNow();
    if (submitRetries > 0 && snap.outcome !== 'confirmed' && !submitting && snap.locked && live()) {
      if (submitRetries < 3 || snap.outcome === 'unconfirmed') void runSubmit(true);
    }
  };
  const onOffline = () => publish({ online: false });
  const onVisible = () => { if (document.visibilityState === 'visible') queue.retrySlowNow(); };
  const onPageHide = () => { if (snap.outcome !== 'confirmed') flushCopy(); };
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisible);
  // ENROLL-0060 FR-052 / EXAMWRITE-0068 FR-008: displacement or shell session-expiry
  // can fire saveAllDrafts() inside the 1s coalesce window before our own 401 runs.
  const unregisterDraftSaver = registerDraftSaver(() => {
    if (!live() || snap.readOnly || snap.phase !== 'ready' || snap.recovery || snap.outcome === 'confirmed') return false;
    if (!queue.isDirty()) return false;
    return flushCopy().kept;
  });

  return {
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    getSnapshot: () => snap,
    start: () => { void open().catch((err) => {
      if (!live()) return;
      host.pageNotice('error', 'Không tải được bài: ' + (((err as any)?.message) || 'không xác định'));
      finish(false);
    }); },
    isDirty: () => queue.isDirty(),
    getText: () => text,
    lastSavedLabel: () => clockLabel(snap.lastSavedAt),
    flushCopy: () => flushCopy().kept,
    flush: async (): Promise<{ secured: boolean; unsaved: number }> => {
      if (!snap.readOnly && queue.isDirty() && writeRight && snap.session === 'active') { queue.request(); await queue.whenIdle(); }
      const dirty = queue.isDirty();
      const kept = dirty ? flushCopy().kept : true;
      return { secured: !dirty || kept, unsaved: dirty ? 1 : 0 };
    },
    setWriteRight(canWrite: boolean) {
      writeRight = canWrite;
      if (!live()) return;
      publish({ canWrite });
      if (canWrite && wantSubmit && !snap.readOnly) { wantSubmit = false; void runSubmit(true); return; }
      if (canWrite && wantSave && !snap.readOnly) { wantSave = false; queue.request(); }
    },
    async reloadFromServer() {
      if (!live()) return;
      try {
        const data: Any = await host.api.getWith(pathFor(assignmentId, ''), undefined, NO_REDIRECT);
        // `draft: null` is the API's answer for "nothing saved yet" (same as the open preflight: empty text).
        const known = data?.draft === null || typeof data?.draft?.draft_text === 'string';
        if (!known) {
          // A reply without the draft cannot be reconciled with a pending restored copy: do not grant the write.
          if (queue.isDirty()) throw new Error('draft missing in reload');
          return;
        }
        const server: string = data.draft === null ? '' : data.draft.draft_text;
        draftRevision = data.draft?.updated_at ?? null;
        if (!queue.isDirty()) {
          if (server !== text) {
            text = server; queueBase(server);
            // A pending choice must offer the freshly read server text, not the one from the open.
            const pending = snap.recovery;
            const receipt = pendingReceipt();
            if (pending && receipt && !receipt.textReplaced) {
              const decision = decideOpen(server, draftRevision);
              if (decision.action === 'ask') { publish({ text, recovery: decision }); return; }
              text = receipt.essayText;
              publish({ text, recovery: null });
              if (submitAfterChoice) { submitAfterChoice = false; void runSubmit(true); }
              return;
            }
            publish({ text, ...(pending ? { recovery: { ...pending, server: { text: server, wordCount: countWords(server), savedAt: data?.draft?.updated_at ?? pending.server.savedAt } } } : {}) });
          }
        } else if (server !== text && server !== queue.state.ackedText && !snap.readOnly && !snap.recovery) {
          // A restored copy waits for the write right, but the server moved on meanwhile (the other tab saved):
          // never upload the older copy over it. Ask, with both texts kept (FR-009).
          const copy = readWritingCopy(host.storage(), scope);
          const local = text;
          writeCopyNow();
          wantSave = false;
          text = server; queueBase(server);
          publish({ text, recovery: {
            action: 'ask',
            local: { text: local, wordCount: countWords(local), savedAt: copy?.savedAt ?? null },
            server: { text: server, wordCount: countWords(server), savedAt: data?.draft?.updated_at ?? null },
          } as any });
        }
      } catch (err) {
        if (errorStatus(err) === 401) markSessionExpired();
        // The takeover must not be granted on top of text that was never compared with the server: the guard goes 'stuck'.
        throw err;
      }
    },
    setText(value: string) {
      if (snap.readOnly || snap.locked || !writeRight || closed) return;
      text = value;
      publish({ text: value, notice: snap.notice?.kind === 'error' ? null : snap.notice });
      scheduleCopy();
      if (autosaveTimer) clearTimeout(autosaveTimer);
      autosaveTimer = setTimeout(() => { autosaveTimer = null; if (live()) requestSave(); }, AUTOSAVE_MS);
    },
    saveNow() {
      if (snap.readOnly || snap.locked || !writeRight) return;
      if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
      if (!writeRight) { wantSave = true; return; }
      queue.retryNow();
    },
    chooseRecovery(choice: 'local' | 'server') {
      const decision = snap.recovery;
      if (!decision) return;
      const applied = applyChoice(decision, choice);
      text = applied.text;
      if (decision.afterSubmit || pendingReceipt()?.textReplaced === false) {
        // Either text may be on the server, on this device, or only in the receipt: keep the pick, then drop the rest.
        applied.upload = queue.isDirty();
        const kept = applied.upload && writeCopyNow();
        if (!applied.upload) removeWritingCopy(host.storage(), scope);
        if (choice === 'server' || kept || !applied.upload) clearLocalDraft(host.tabStorage?.(), host.accountId, assignmentId);
        if (choice === 'local' || kept || !applied.upload) helper()?.remove(host.accountId, assignmentId);
      } else if (applied.clearCopy) removeWritingCopy(host.storage(), scope);
      keepBesideEarlier();
      publish({ text, recovery: null });
      if (submitAfterChoice) { submitAfterChoice = false; void runSubmit(true); return; }
      if (applied.upload) requestSave();
    },
    /** On `copy` and `cut` in the essay box. */
    onCopy: ownText.remember,
    /** Answers at once, so the box can stop the paste. The learner's own words always go through, unlogged. */
    onPaste(pasted: string): 'blocked' | 'allowed' {
      if (ownText.owns(pasted)) return 'allowed';
      const { length } = pasted;
      const blocked = length > PASTE_BLOCK_THRESHOLD;
      if (blocked) publish({ notice: { kind: 'warning', text: 'Không dán được đoạn dài ' + length + ' ký tự. Bạn hãy tự gõ bài.' } });
      if ((blocked || length > PASTE_LOG_THRESHOLD) && writeRight) {
        void host.api.postWith(pathFor(assignmentId, '/paste-log'), { char_count: length, blocked }, undefined, NO_REDIRECT)
          .catch(() => undefined);
      }
      return blocked ? 'blocked' : 'allowed';
    },
    /** FR-005 step 1, 2 (not graded, short or structure), and 3: which box comes next. */
    async beforeSubmit(
      skipSpell = false,
      skipStructure = false,
    ): Promise<
      | { next: 'spell'; issues: Any[] }
      | { next: 'ungraded'; title: string; body: string }
      | { next: 'short'; words: number }
      | { next: 'structure'; hints: string[] }
      | { next: 'confirm' }
    > {
      const words = countWords(text);
      if (!skipSpell && snap.allowSoftCheck) {
        let issues: Any[] = [];
        try { issues = await host.runSpellCheck(text); } catch { issues = []; }
        if (issues.length) return { next: 'spell', issues };
      }
      // The server's own count decides this one, so it comes before the Task minimum.
      const ungraded = ungradedEssayWarning(text);
      if (ungraded) return { next: 'ungraded', title: ungraded.title, body: ungraded.body };
      if (words < snap.target) return { next: 'short', words };
      if (!skipStructure && snap.allowSoftCheck) {
        const hints = writingStructureHints({ text, taskType: snap.taskType });
        if (hints.length) return { next: 'structure', hints };
      }
      return { next: 'confirm' };
    },
    shortEssayBucket: () => wordsBucket(countWords(text)),
    submit: () => runSubmit(false),
    retrySubmit() { submitRetries = 0; void runSubmit(true); },
    async retryImage() {
      try {
        const fresh: Any = await host.api.getWith(pathFor(assignmentId, ''), undefined, NO_REDIRECT);
        const prompt = fresh?.assignment?.writing_prompts || {};
        if (live()) publish({ promptImageUrl: prompt.prompt_image_url || '', promptImageFailed: !prompt.prompt_image_url && prompt.prompt_image_lookup_failed === true });
      } catch { /* the failure line stays */ }
    },
    /** EXAM-IMAGE-LOAD-FAIL-1: a fresh address for the chart; nothing else in the room changes. */
    async freshImage(): Promise<string | null> {
      const fresh: Any = await boundedExamSave((signal: AbortSignal) => host.api.getWith(pathFor(assignmentId, ''), undefined, { ...NO_REDIRECT, signal }), EXAM_READ_DEADLINE_MS);
      return live() ? fresh?.assignment?.writing_prompts?.prompt_image_url || null : null;
    },
    dismissNotice() { publish({ notice: null }); },
    /** FR-010. */
    async requestClose(): Promise<CloseResult> {
      if (snap.readOnly || closed || snap.phase === 'loading' || snap.outcome === 'confirmed') { finish(true, true); return { kind: 'closed' }; }
      if (queue.isDirty() && writeRight && snap.session === 'active') { queue.request(); await queue.whenIdle(); }
      if (!queue.isDirty()) {
        const label = clockLabel(snap.lastSavedAt);
        if (label) host.pageNotice('success', 'Đã lưu lúc ' + label + '.');
        finish(true, true);
        return { kind: 'closed' };
      }
      const kept = flushCopy().kept;
      return { kind: 'unsaved', copyKept: kept, lastSavedLabel: clockLabel(snap.lastSavedAt) };
    },
    /** Only offered when the read-back matched (FR-010). */
    closeKeepingCopy(): boolean {
      if (!flushCopy().kept) return false;
      finish(true, true);
      return true;
    },
    expire,
    exitHref: () => host.returnHref?.() ?? '/writing/dashboard',
    /** The page under the room went away (Back, another account): keep the last second of typing on this machine. */
    dispose() {
      // Not live(): by now the page has already marked itself dead.
      leaving = true;
      if (!closed && snap.outcome !== 'confirmed') flushCopy();
      finish(false);
    },
  };
}

export type WritingRoomController = ReturnType<typeof createWritingRoomController>;
