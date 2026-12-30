'use client';

import { ungradedEssayWarning } from '@/lib/writing-short-essay.mjs';
import { getBrowserJson } from '@/lib/browser-api';
import {
  canOpenSelfPractice,
  formatElapsedCountUp,
  normalizeSelfPracticeEligibility,
  selfPracticeLockedText,
  selfPracticeQuotaBannerText,
} from '@/lib/writing-self-practice-model.mjs';

import { submitCreditNotice, type NoticeLink } from './writing-submit-credit-notice';

export type SelfPracticeEligibility = NonNullable<ReturnType<typeof normalizeSelfPracticeEligibility>>;

export type SelfPracticePasteEvent = {
  char_count: number;
  timestamp: string;
};

export type SelfPracticeModalSession = {
  sessionId: string;
  promptId: string;
  taskType?: string;
  examOnly?: boolean;
  startedAtMs: number;
  elapsedBase: number;
  pasteEvents: SelfPracticePasteEvent[];
  pendingRequestId: string | null;
  pendingText: string | null;
  /** The submit button is off because today's turns are used up, not because a submit is running. */
  quotaLocked?: boolean;
  lastOutlineCopy?: { text: string; kind: 'copy' | 'cut'; copiedAt: number; hasExternalPaste?: boolean } | null;
  lastManagedOpen?: boolean;
  outlineOpenTracked?: boolean;
  outlineHasExternalPaste?: boolean;
  saveSeq?: number;
  saveQueue?: Promise<DraftSaveStatus> | null;
};

export function recordSelfPracticePaste(
  sp: SelfPracticeModalSession,
  evt: SelfPracticePasteEvent,
  maxEvents = 200,
) {
  sp.pasteEvents.push(evt);
  while (sp.pasteEvents.length > maxEvents) {
    // Drop the oldest non-suspicious (<50 char) paste first so suspicious
    // high-char events stay preserved inside the 200-entry PATCH /draft cap.
    const idx = sp.pasteEvents.findIndex((item) => Number(item?.char_count || 0) < 50);
    if (idx >= 0) {
      sp.pasteEvents.splice(idx, 1);
    } else {
      sp.pasteEvents.shift();
    }
  }
}

export type SelfPracticeUiHooks = {
  $: (id: string) => HTMLElement | null;
  escapeHtml: (value: unknown) => string;
  statusCode: (err: any) => number | null | undefined;
  showSubmissionNotice: (kind: 'success' | 'warning' | 'error', text: string) => void;
  showModalNotice: (kind: 'success' | 'warning' | 'error', text: string, links?: NoticeLink[]) => void;
  hideModalNotice: () => void;
  hideDraftSaveError: () => void;
  showDraftSaveError: (msg: string) => void;
  updateModalWordCount: () => void;
  applyModalPromptImage: (prompt: any, ms: any, assignmentId: string) => void;
  closeModal: (ms: any) => void;
  reloadLists: (api: any, ms: any) => Promise<any>;
  onEligibilityChange?: (ms: any) => void;
  resetOutlinePanel?: (ms?: any) => void;
  syncOutlinePanel?: (ms: any, sp: SelfPracticeModalSession, isCurrent: () => boolean) => void;
  clearOutlineOnSubmit?: (ms: any, sp: SelfPracticeModalSession) => void;
  taskLabels: Record<string, string>;
};

/** Reads the turns again once they are back; nothing to wait for while some are left. */
function armQuotaReset(ps: any) {
  if (ps.quotaResetTimer) clearTimeout(ps.quotaResetTimer);
  ps.quotaResetTimer = null;
  const elig: SelfPracticeEligibility | null = ps.selfPractice;
  const wait = elig && elig.remaining <= 0 && elig.resetAt ? Date.parse(elig.resetAt) - Date.now() : NaN;
  // A second late, so the server's day has turned too. Already past: the next return to the tab reads.
  if (wait > 0) ps.quotaResetTimer = setTimeout(() => ps.onQuotaReset?.(), wait + 1000);
}

/**
 * The turns were used up and `reset_at` has passed: read them once and, with a
 * turn back, let the open essay be submitted. A failed read keeps what is known.
 */
export async function refreshQuotaAfterReset(ms: any, hooks: SelfPracticeUiHooks): Promise<boolean> {
  const ps = ms.page;
  const before: SelfPracticeEligibility | null = ps.selfPractice;
  if (!before || before.remaining > 0 || ps.selfPracticeLoading) return false;
  if (!before.resetAt || !(Date.now() >= Date.parse(before.resetAt))) return false;
  const generation = ps.generation;
  const elig = await fetchSelfPracticeEligibility(hooks.$, ps);
  if (ps.dead || ps.generation !== generation) return false;
  if (!elig) {
    ps.selfPractice = before;
    renderSelfPracticeBanner(hooks.$, before);
    return false;
  }
  const sp: SelfPracticeModalSession | null = ms.selfPractice;
  if (elig.remaining > 0 && sp?.quotaLocked && ms.workspaceReady && !ms.dead) {
    sp.quotaLocked = false;
    const submitBtn = hooks.$('modal-btn-submit') as HTMLButtonElement | null;
    if (submitBtn) submitBtn.disabled = false;
    hooks.showModalNotice('success', selfPracticeQuotaBannerText(elig)!.text);
  }
  return true;
}

function syncEligibilityFromQuota(
  ms: any,
  hooks: SelfPracticeUiHooks,
  quota: any,
): SelfPracticeEligibility | null {
  if (!quota || typeof quota !== 'object') return ms.page?.selfPractice || null;
  const prev = ms.page?.selfPractice || null;
  const activeRaw = Array.isArray(quota.active_sessions)
    ? quota.active_sessions
    : Array.isArray(prev?.activeSessions)
      ? prev.activeSessions.map((item: any) => ({
          session_id: item.sessionId,
          prompt_id: item.promptId,
          status: item.status,
          word_count: item.wordCount,
          updated_at: item.updatedAt,
        }))
      : [];
  // The essay now open is a draft too, though it is newer than the last list of drafts.
  const open: SelfPracticeModalSession | null = ms.selfPractice;
  if (open && !activeRaw.some((item: any) => item?.session_id === open.sessionId)) {
    activeRaw.push({ session_id: open.sessionId, prompt_id: open.promptId, status: 'in_progress' });
  }
  const merged = normalizeSelfPracticeEligibility({
    enabled: prev ? prev.enabled : true,
    eligible: prev ? prev.eligible : true,
    reason: prev?.reason ?? null,
    limit: quota.limit ?? prev?.limit ?? 1,
    used: quota.used ?? prev?.used ?? 0,
    remaining: quota.remaining ?? prev?.remaining,
    quota_date: quota.quota_date ?? prev?.quotaDate ?? null,
    reset_at: quota.reset_at ?? prev?.resetAt ?? null,
    active_sessions: activeRaw,
  });
  if (ms.page && merged) {
    ms.page.selfPractice = merged;
    armQuotaReset(ms.page);
  }
  renderSelfPracticeBanner(hooks.$, merged);
  hooks.onEligibilityChange?.(ms);
  return merged;
}

const SAIGON_QUOTA_UNAVAILABLE_MSG = 'Chưa kiểm tra được lượt tự luyện hôm nay. Vui lòng thử lại sau.';

/**
 * The most `elapsed_seconds` the server takes on PATCH /draft; one second more is a 422
 * and the writing is neither saved nor submitted. This clock runs on while the machine
 * sleeps, so a tab left open overnight gets there.
 */
const SELF_PRACTICE_ELAPSED_MAX_SECONDS = 86_400;

export function currentSelfPracticeElapsed(sp: SelfPracticeModalSession): number {
  const elapsed = sp.elapsedBase + Math.max(0, Math.floor((Date.now() - sp.startedAtMs) / 1000));
  return Math.min(SELF_PRACTICE_ELAPSED_MAX_SECONDS, elapsed);
}

export function renderSelfPracticeBanner(
  $: (id: string) => HTMLElement | null,
  elig: SelfPracticeEligibility | null,
) {
  const banner = $('pb-self-practice-banner');
  if (!banner) return;
  const info = selfPracticeQuotaBannerText(elig);
  if (!info) {
    banner.className = 'wd-self-practice-banner hidden';
    banner.textContent = '';
    return;
  }
  banner.className = `wd-self-practice-banner wd-self-practice-banner--${info.tone}`;
  banner.textContent = info.text;
}

export async function fetchSelfPracticeEligibility(
  $: (id: string) => HTMLElement | null,
  ps: any,
): Promise<SelfPracticeEligibility | null> {
  const generation = ps.generation;
  ps.selfPracticeLoading = true;
  try {
    const raw = await getBrowserJson('/api/writing/self-practice/eligibility');
    if (ps.dead || ps.generation !== generation) return null;
    const normalized = normalizeSelfPracticeEligibility(raw);
    ps.selfPractice = normalized;
    armQuotaReset(ps);
    renderSelfPracticeBanner($, normalized);
    return normalized;
  } catch {
    if (!ps.dead && ps.generation === generation) {
      ps.selfPractice = null;
      renderSelfPracticeBanner($, null);
    }
    return null;
  } finally {
    if (ps.generation === generation) ps.selfPracticeLoading = false;
  }
}

function makeRequestUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function errDetail(err: any): { errorCode: string | null; message: string } {
  const detail = err?.detail && typeof err.detail === 'object' ? err.detail : null;
  const errorCode = typeof detail?.error_code === 'string'
    ? detail.error_code
    : (typeof detail?.code === 'string' ? detail.code : null);
  const message = (typeof detail?.message === 'string' && detail.message)
    || (typeof err?.message === 'string' && err.message)
    || 'Không thực hiện được yêu cầu.';
  return { errorCode, message };
}

type DraftSaveStatus = 'saved' | 'conflict' | 'error';

const _sessionSaveQueue = new Map<string, Promise<DraftSaveStatus>>();
const _sessionSaveSeq = new Map<string, number>();
const _promptSaveQueue = new Map<string, Promise<DraftSaveStatus>>();

export async function openSelfPracticeSession(
  promptId: string,
  api: any,
  ms: any,
  hooks: SelfPracticeUiHooks,
  returnFocusEl?: HTMLElement | null,
) {
  const { $, showSubmissionNotice, hideModalNotice, hideDraftSaveError, updateModalWordCount, applyModalPromptImage, closeModal, taskLabels } = hooks;
  const ps = ms.page;
  const elig: SelfPracticeEligibility | null = ps.selfPractice;

  // An open exam room owns the editor; replacing it here would drop its unsaved text.
  if (ms.room) {
    showSubmissionNotice('warning', 'Bạn đang viết một bài khác. Hãy đóng bài đang mở trước khi mở bài này.');
    return;
  }
  // No editor to write in: say so before any state is cleared or a session is opened on the server.
  if (!$('submit-modal') || !$('modal-essay-textarea')) {
    showSubmissionNotice('warning', 'Chưa mở được khung viết. Tải lại trang rồi bấm lại.');
    return;
  }
  if (!elig || !elig.enabled) {
    showSubmissionNotice('warning', 'Tính năng tự luyện Writing hiện chưa được bật.');
    return;
  }
  if (!elig.eligible) {
    showSubmissionNotice('warning', 'Tài khoản cần có quyền Writing để viết bài tự luyện.');
    return;
  }
  // A draft opens without a turn; only a new essay, and the submit button below, need one.
  if (!canOpenSelfPractice(elig, promptId)) {
    showSubmissionNotice('warning', selfPracticeLockedText(elig.limit));
    return;
  }

  ms.admission?.dispose();
  ms.admission = null;
  ms.assignmentId = null;
  ms.composeScratchpad = false;
  ms.returnFocus = returnFocusEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  ms.workspaceReady = false;
  ms.draftRecovery = null;
  ms.allowSoftCheck = false;
  ms.dead = false;
  if (ms.countdownInterval) { clearInterval(ms.countdownInterval); ms.countdownInterval = null; }
  if (ms.elapsedInterval) { clearInterval(ms.elapsedInterval); ms.elapsedInterval = null; }
  if (ms.autoSaveTimer) { clearTimeout(ms.autoSaveTimer); ms.autoSaveTimer = null; }

  const staleTextarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  if (staleTextarea) staleTextarea.value = '';
  hideModalNotice();
  hideDraftSaveError();
  hooks.resetOutlinePanel?.(ms);

  const openGeneration = ++ms.openGeneration;
  const isCurrent = () => !ms.dead && ms.openGeneration === openGeneration;

  const modal = $('submit-modal');
  if (modal) modal.classList.remove('hidden');
  ($('modal-close') as HTMLButtonElement | null)?.focus();
  $('modal-loading')?.classList.remove('hidden');
  $('modal-content')?.classList.add('hidden');

  try {
    const pendingPromptSave = _promptSaveQueue.get(promptId);
    if (pendingPromptSave) {
      await pendingPromptSave.catch(() => {});
    }
    const session: any = await api.post('/api/writing/self-practice/sessions', { prompt_id: promptId });
    if (!isCurrent()) return;
    if (!session || !session.session_id) throw new Error('Máy chủ không trả về phiên tự luyện.');

    const prompt = session.prompt || {};
    const taskType = String(prompt.task_type || 'task2');
    const sp: SelfPracticeModalSession = {
      sessionId: String(session.session_id),
      promptId: String(session.prompt_id || promptId),
      taskType,
      examOnly: Boolean(prompt.exam_only),
      startedAtMs: Date.now(),
      elapsedBase: Number(session.elapsed_seconds || 0) || 0,
      pasteEvents: Array.isArray(session.paste_events) ? session.paste_events : [],
      pendingRequestId: null,
      pendingText: null,
      lastOutlineCopy: null,
      lastManagedOpen: false,
      outlineOpenTracked: false,
    };
    ms.selfPractice = sp;

    const titleEl = $('modal-title');
    if (titleEl) titleEl.textContent = prompt.title || 'Tự luyện Writing';
    const metaEl = $('modal-prompt-meta');
    if (metaEl) metaEl.textContent = `${taskLabels[taskType] || taskType} · Tự luyện`;
    const pTitleEl = $('modal-prompt-title');
    if (pTitleEl) pTitleEl.textContent = prompt.title || '';
    const pTextEl = $('modal-prompt-text');
    if (pTextEl) pTextEl.textContent = prompt.prompt_text || '';
    const learnEl = $('modal-task1-learn');
    if (learnEl) {
      const showLearn = taskType === 'task1_academic' && !sp.examOnly;
      learnEl.hidden = !showLearn;
      learnEl.classList.toggle('hidden', !showLearn);
    }
    applyModalPromptImage(prompt, ms, '');

    $('modal-instructions')?.classList.add('hidden');
    $('modal-archived')?.classList.add('hidden');

    const bannerEl = $('modal-timer');
    const labelEl = bannerEl?.querySelector('.wd-modal-timer__label');
    const totalEl = $('modal-timer-total');
    const displayEl = $('modal-timer-display');
    if (bannerEl) {
      bannerEl.classList.remove('hidden');
      bannerEl.classList.add('wd-modal-timer--untimed');
    }
    if (labelEl) labelEl.textContent = 'Tự luyện · Không giới hạn thời gian';
    if (totalEl) totalEl.textContent = 'Chấm AI ngay · Bản nháp tự lưu khi bạn viết';
    if (displayEl) {
      displayEl.classList.remove('text-red-500', 'text-amber-400');
      displayEl.textContent = formatElapsedCountUp(currentSelfPracticeElapsed(sp));
    }
    ms.elapsedInterval = setInterval(() => {
      if (!isCurrent() || ms.selfPractice !== sp) return;
      const d = $('modal-timer-display');
      if (d) d.textContent = formatElapsedCountUp(currentSelfPracticeElapsed(sp));
    }, 1000);

    const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
    if (textarea) {
      textarea.value = session.draft_text || '';
      textarea.readOnly = false;
      textarea.dataset.wordTarget = taskType === 'task2' ? '250' : '150';
    }
    const saveBtn = $('modal-btn-save') as HTMLButtonElement | null;
    const submitBtn = $('modal-btn-submit') as HTMLButtonElement | null;
    saveBtn?.classList.remove('hidden');
    submitBtn?.classList.remove('hidden');
    if (saveBtn) saveBtn.disabled = false;

    const syncedElig = session.quota ? syncEligibilityFromQuota(ms, hooks, session.quota) : ps.selfPractice;
    const exhausted = Boolean(syncedElig && syncedElig.remaining <= 0);
    if (submitBtn) submitBtn.disabled = exhausted;
    sp.quotaLocked = exhausted;

    ms.workspaceReady = true;
    $('modal-loading')?.classList.add('hidden');
    $('modal-content')?.classList.remove('hidden');
    hooks.syncOutlinePanel?.(ms, sp, isCurrent);
    updateModalWordCount();
    if (syncedElig) {
      const info = selfPracticeQuotaBannerText(syncedElig);
      if (exhausted) {
        hooks.showModalNotice('warning', selfPracticeLockedText(syncedElig.limit));
      } else if (info?.text) {
        hooks.showModalNotice('success', info.text);
      }
    }
    textarea?.focus();
  } catch (err: any) {
    if (!isCurrent()) return;
    const { message } = errDetail(err);
    showSubmissionNotice('error', message || SAIGON_QUOTA_UNAVAILABLE_MSG);
    closeModal(ms);
  }
}

async function saveSelfPracticeDraftStatus(ms: any, hooks: SelfPracticeUiHooks, unloading = false): Promise<DraftSaveStatus> {
  const sp: SelfPracticeModalSession | null = ms.selfPractice;
  if (!sp || !ms.workspaceReady || ms.dead) return 'error';
  const { $, statusCode, hideDraftSaveError, showDraftSaveError } = hooks;
  const generation = ms.openGeneration;
  const isCurrent = () => !ms.dead && ms.workspaceReady && ms.openGeneration === generation && ms.selfPractice === sp;
  const sessionId = sp.sessionId;
  const promptId = sp.promptId;
  const api = (window as any).api;
  const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  const payload = {
    draft_text: textarea ? textarea.value || '' : '',
    elapsed_seconds: currentSelfPracticeElapsed(sp),
    paste_events: sp.pasteEvents.slice(-200),
  };
  const seq = (_sessionSaveSeq.get(sessionId) || 0) + 1;
  _sessionSaveSeq.set(sessionId, seq);
  sp.saveSeq = seq;
  const prev = _sessionSaveQueue.get(sessionId) || sp.saveQueue || null;

  const execSave = async (): Promise<DraftSaveStatus> => {
    const showUi = () => isCurrent() && _sessionSaveSeq.get(sessionId) === seq;
    const pending = $('modal-save-pending');
    const saved = $('modal-save-status');
    if (showUi()) {
      if (pending) pending.classList.remove('hidden');
      if (saved) saved.classList.add('hidden');
    }

    try {
      const path = `/api/writing/self-practice/sessions/${encodeURIComponent(sessionId)}/draft`;
      const reply: any = unloading
        ? await api.patchWith(path, payload, undefined, { keepalive: true, noRedirect: true })
        : await api.patch(path, payload);
      if (!reply || reply.session_id !== sessionId) {
        throw new Error('Máy chủ chưa xác nhận bản nháp.');
      }
      if (!showUi()) return 'saved';
      if (pending) pending.classList.add('hidden');
      if (saved) saved.classList.remove('hidden');
      hideDraftSaveError();
      setTimeout(() => { if (showUi() && saved) saved.classList.add('hidden'); }, 2000);
      return 'saved';
    } catch (err: any) {
      if (showUi()) {
        if (pending) pending.classList.add('hidden');
        showDraftSaveError('Không lưu được bản nháp: ' + errDetail(err).message);
      }
      return statusCode(err) === 409 ? 'conflict' : 'error';
    }
  };

  // A document that is going away cannot wait for the save before this one.
  const run = prev && !unloading ? prev.catch(() => 'error' as DraftSaveStatus).then(execSave) : execSave();
  const tracked = run.finally(() => {
    if (_sessionSaveQueue.get(sessionId) === tracked) _sessionSaveQueue.delete(sessionId);
    if (_promptSaveQueue.get(promptId) === tracked) _promptSaveQueue.delete(promptId);
    if (sp.saveQueue === tracked) sp.saveQueue = null;
  });
  _sessionSaveQueue.set(sessionId, tracked);
  _promptSaveQueue.set(promptId, tracked);
  sp.saveQueue = tracked;
  return await tracked;
}

export async function saveSelfPracticeDraft(ms: any, hooks: SelfPracticeUiHooks, unloading = false): Promise<boolean> {
  return (await saveSelfPracticeDraftStatus(ms, hooks, unloading)) === 'saved';
}

type ReconcileOutcome =
  | { status: 'committed'; receipt: any }
  | { status: 'submitting'; receipt: any }
  | { status: 'not_found' }
  | { status: 'error' };

async function reconcileSelfPracticeSubmission(
  api: any,
  statusCode: (err: any) => number | null | undefined,
  sessionId: string,
  requestId: string,
): Promise<ReconcileOutcome> {
  try {
    const res = await api.get(
      `/api/writing/self-practice/sessions/${encodeURIComponent(sessionId)}/submission?request_id=${encodeURIComponent(requestId)}`,
    );
    if (res && res.essay_id) return { status: 'committed', receipt: res };
    if (res && res.status === 'submitting') return { status: 'submitting', receipt: res };
    return { status: 'not_found' };
  } catch (err: any) {
    if (statusCode(err) === 404) {
      return { status: 'not_found' };
    }
    return { status: 'error' };
  }
}

export async function submitSelfPracticeFromModal(ms: any, force: boolean, hooks: SelfPracticeUiHooks) {
  const sp: SelfPracticeModalSession | null = ms.selfPractice;
  if (!sp || !ms.workspaceReady || ms.dead) return;
  const { $, statusCode, showSubmissionNotice, showModalNotice, hideDraftSaveError, closeModal, reloadLists } = hooks;
  const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  const text = textarea ? textarea.value : '';

  if (!force) {
    // An ungraded essay does not use a daily turn, so its question must not say so.
    const question = ungradedEssayWarning(text)?.question
      ?? 'Sau khi nộp bạn không thể chỉnh sửa và bài sẽ dùng 1 lượt tự luyện hôm nay. Tiếp tục?';
    if (!confirm(question)) return;
  }

  const trimmed = (textarea ? textarea.value : text).trim();
  const priorPendingId = sp.pendingRequestId;

  const submitBtn = $('modal-btn-submit') as HTMLButtonElement | null;
  const saveBtn = $('modal-btn-save') as HTMLButtonElement | null;
  if (submitBtn) submitBtn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  if (ms.autoSaveTimer) { clearTimeout(ms.autoSaveTimer); ms.autoSaveTimer = null; }

  const generation = ms.openGeneration;
  const isCurrent = () => !ms.dead && ms.openGeneration === generation && ms.selfPractice === sp;
  const api = (window as any).api;

  const finishSubmission = async (rec: any, noticeText?: string) => {
    sp.pendingRequestId = null;
    sp.pendingText = null;
    hooks.clearOutlineOnSubmit?.(ms, sp);
    hideDraftSaveError();
    if (rec.is_flagged) {
      showSubmissionNotice('warning', rec.message || 'Bài đã nộp nhưng không được chấm do vi phạm kiểm tra nội dung.');
    } else if (noticeText) {
      showSubmissionNotice('success', noticeText);
    } else {
      showSubmissionNotice('success', 'Đã gửi bài tự luyện! AI đang chấm và sẽ tự trả kết quả ở mục Bài đã viết.');
    }
    closeModal(ms);
    await Promise.all([reloadLists(api, ms), fetchSelfPracticeEligibility($, ms.page)]);
    if (!ms.dead) hooks.onEligibilityChange?.(ms);
  };

  let keepSubmitDisabled = false;
  const requestId = priorPendingId && sp.pendingText === trimmed ? priorPendingId : makeRequestUuid();
  try {
    // Reconcile any unconfirmed (pendingRequestId, pendingText) BEFORE modifying it or patching draft.
    // Never overwrite sp.pendingRequestId on transient reconcile errors or before PATCH succeeds.
    if (priorPendingId) {
      const priorOutcome = await reconcileSelfPracticeSubmission(api, statusCode, sp.sessionId, priorPendingId);
      if (!isCurrent()) return;
      if (priorOutcome.status === 'committed') {
        await finishSubmission(priorOutcome.receipt, 'Đã đối chiếu: bài tự luyện của bạn đã được nộp thành công.');
        return;
      }
      if (priorOutcome.status === 'submitting') {
        showModalNotice('warning', priorOutcome.receipt.message || 'Bài viết đang được gửi. Vui lòng đợi vài giây rồi bấm nộp lại để đối chiếu.');
        return;
      }
      if (priorOutcome.status === 'error') {
        showModalNotice('warning', 'Không kiểm tra được trạng thái lần nộp trước do lỗi mạng. Văn bản vẫn được giữ; vui lòng bấm nộp lại.');
        return;
      }
    }

    const saveStatus = await saveSelfPracticeDraftStatus(ms, hooks);
    if (!isCurrent()) return;
    if (saveStatus === 'conflict') {
      const recId = priorPendingId || requestId;
      const recOutcome = await reconcileSelfPracticeSubmission(api, statusCode, sp.sessionId, recId);
      if (!isCurrent()) return;
      if (recOutcome.status === 'committed') {
        await finishSubmission(recOutcome.receipt, 'Đã đối chiếu: bài tự luyện của bạn đã được nộp thành công.');
        return;
      }
      if (recOutcome.status === 'submitting') {
        sp.pendingRequestId = recId;
        showModalNotice('warning', recOutcome.receipt.message || 'Bài viết đang được gửi. Vui lòng đợi vài giây rồi bấm nộp lại để đối chiếu.');
        return;
      }
      if (recOutcome.status === 'error') {
        sp.pendingRequestId = recId;
        showModalNotice('warning', 'Không kiểm tra được trạng thái bài nộp do lỗi mạng. Vui lòng bấm nộp lại để đối chiếu.');
        return;
      }
      showModalNotice('error', 'Bài viết đã được nộp hoặc đang xử lý. Vui lòng tải lại danh sách.');
      return;
    }
    if (saveStatus === 'error') {
      showModalNotice(
        'error',
        'Không thể đồng bộ bản nháp trước khi nộp. Văn bản vẫn được giữ nguyên; vui lòng bấm nộp lại.',
      );
      return;
    }

    sp.pendingRequestId = requestId;
    sp.pendingText = trimmed;

    const res: any = await api.post(
      `/api/writing/self-practice/sessions/${encodeURIComponent(sp.sessionId)}/submit`,
      { essay_text: trimmed, request_id: requestId },
    );
    if (!isCurrent()) return;

    if (res && res.status === 'submitting' && !res.essay_id) {
      showModalNotice('warning', res.message || 'Bài viết đang được gửi. Vui lòng đợi vài giây…');
      const recOutcome = await reconcileSelfPracticeSubmission(api, statusCode, sp.sessionId, requestId);
      if (!isCurrent()) return;
      if (recOutcome.status !== 'committed') return;
      await finishSubmission(recOutcome.receipt, 'Đã gửi bài tự luyện! AI đang chấm, kết quả sẽ hiển thị ở mục Bài đã viết.');
      return;
    }

    if (!res || !res.essay_id) {
      throw new Error('Phản hồi nộp bài không hợp lệ.');
    }
    await finishSubmission(res);
  } catch (err: any) {
    if (!isCurrent()) return;
    const code = statusCode(err);
    const { errorCode, message } = errDetail(err);

    if (code === 429 || errorCode === 'daily_limit_reached') {
      sp.pendingRequestId = null;
      sp.pendingText = null;
      const [, refreshedRaw] = await Promise.all([
        saveSelfPracticeDraft(ms, hooks),
        fetchSelfPracticeEligibility($, ms.page),
      ]);
      if (!isCurrent()) return;
      let refreshed = refreshedRaw;
      if (!refreshed && err?.detail && typeof err.detail === 'object') {
        refreshed = syncEligibilityFromQuota(ms, hooks, err.detail);
      } else {
        hooks.onEligibilityChange?.(ms);
      }
      keepSubmitDisabled = !refreshed || refreshed.remaining <= 0;
      sp.quotaLocked = keepSubmitDisabled;
      // The essay stays open and saved: say when it can go, not "write on tomorrow".
      if (!refreshed) showModalNotice('warning', message);
      else if (keepSubmitDisabled) showModalNotice('warning', selfPracticeLockedText(refreshed.limit));
      else showModalNotice('success', selfPracticeQuotaBannerText(refreshed)?.text || message);
      return;
    }
    // D-324: out of credits / no entitlement are told apart by error_code, with a way forward.
    // 409 stays with the reconcile branch below.
    const credit = code === 409 ? null : submitCreditNotice(err, code);
    if (credit) {
      await saveSelfPracticeDraft(ms, hooks);
      if (!isCurrent()) return;
      showModalNotice('error', credit.text, credit.links);
      return;
    }
    if (code === 402 || code === 403 || code === 409) {
      if (code === 409) {
        const recOutcome = await reconcileSelfPracticeSubmission(api, statusCode, sp.sessionId, requestId);
        if (recOutcome.status === 'committed' && isCurrent()) {
          await finishSubmission(recOutcome.receipt, 'Đã đối chiếu: bài tự luyện của bạn đã được nộp thành công.');
          return;
        }
      }
      await saveSelfPracticeDraft(ms, hooks);
      if (!isCurrent()) return;
      showModalNotice('error', message);
      return;
    }
    const recOutcome = await reconcileSelfPracticeSubmission(api, statusCode, sp.sessionId, requestId);
    if (!isCurrent()) return;
    if (recOutcome.status === 'committed') {
      await finishSubmission(recOutcome.receipt, 'Đã đối chiếu: bài tự luyện của bạn đã được nộp thành công.');
    } else {
      await saveSelfPracticeDraft(ms, hooks);
      if (!isCurrent()) return;
      showModalNotice('warning', 'Chưa nhận được xác nhận nộp bài. Bản nháp vẫn được giữ; bạn có thể bấm nộp lại.');
    }
  } finally {
    if (isCurrent()) {
      if (submitBtn) submitBtn.disabled = keepSubmitDisabled;
      if (saveBtn) saveBtn.disabled = false;
    }
  }
}
