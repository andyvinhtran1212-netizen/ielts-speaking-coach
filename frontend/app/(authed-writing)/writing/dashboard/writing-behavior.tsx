'use client';

// WritingBehavior — PHẦN LÕI của tầng hành vi trang Writing Dashboard.
//
// PHẠM VI: quản lý toàn bộ hành vi học viên ở dashboard (Assignment + Essay +
// Tips + Prompt Bank tabs), modal nộp bài, timer countdown, autosave draft,
// anti-paste thresholds, spell check, file upload. Mỗi feature là hợp đồng
// chặn chẽ với backend endpoint và dữ liệu frontend.
//
// VÌ SAO VÁ THẲNG VÀO DOM: cùng lý do ở home-behavior.tsx — vỏ shell là Server
// Component tĩnh (PPR), dữ liệu riêng tư chỉ tới phía client qua `window.api`,
// và DOM là cổng parity G1. Hành vi cũng vậy — học viên bấm nút, modals mở,
// timers tick. Lớp này gắn listener vào các id từ page-shell.tsx.
//
// ANTI-PASTE CONTRACT (CI-gated):
//   < 50 ký tự    → silent, không ghi log
//   50–200 ký tự  → allow + POST /paste-log với blocked:false
//   > 200 ký tự   → preventDefault() + alert + POST /paste-log với blocked:true
//   chữ vừa cắt/chép từ chính bài hoặc dàn ý đang viết → allow, không ghi log,
//   mọi độ dài (FREETRIAL-0047 FR-019, Q-9 bổ sung 24/12/2026)
// Thresholds là cổng đánh giá: thay đổi chúng phá test.
//
// SUBMIT PHẢI GỬI essay_text TƯỜNG MINH (requirement 3). Backend coi essay_text
// là tuỳ chọn và quay về draft cuối cùng nếu thiếu. Vì draft được lưu TRƯỚC
// sửa/paste của người dùng, nếu omit → nộp text cũ âm thầm, lỗi im lặng.
//
// LISTENER TRƯỚC AWAIT (requirement 4): tất cả addEventListener() phải chạy
// ĐỒNG BỘ trước khi `await` lần đầu. Nếu `await api.get()` trước khi gắn click
// listener, người dùng bấm trong khoảng đó rơi vào hư không. Đã xảy ra trên
// `/speaking`.
//
// GLOBALS: window.api, window.getSupabase(), window.renderMarkdown,
// window.WC?.escapeHtml, window.lucide được cung cấp bởi các script mà layout
// nạp. Không import, không gọi initSupabase() — AuthedShell đã làm rồi.

import { Suspense, useEffect, useLayoutEffect, useRef, useState, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { countWords } from '@/lib/writing-word-count.mjs';
import { clockLabel } from '@/lib/writing-exam-room-model.mjs';
import { ungradedEssayWarning } from '@/lib/writing-short-essay.mjs';

import { lazyLegacyRoom } from '@/components/exam-room/lazy-legacy-room';
import { examRoomEnabled } from '@/lib/exam-room/flags.mjs';
import { createWritingRoomController, type RoomHost, type WritingRoomController } from './writing-exam-room-controller';

import { routeFor } from '@/lib/route-registry.mjs';
import { expiredCodeLockCopy, expiredScopeDateVi } from '@/lib/speaking-copy.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { coreOperationHeaders, coreOperationRequest } from '@/lib/core-operation-intent.mjs';
import { createWritingAdmissionController, clearWritingAdmissionIntents, shouldUseWritingAdmission } from '@/lib/writing-admission.mjs';
import { admitCorePlayer, corePlayerUrl } from '@/lib/core-player-affinity.mjs';
import {
  isWritingUnassignedProfileError,
  renderWritingUnassignedProfileHtml,
} from '@/lib/writing-empty-profile.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { getBrowserJson } from '@/lib/browser-api';
import { normalizeWritingContentList, WRITING_LIBRARY_MARKER } from '@/lib/writing-content-navigation.mjs';
import { createWritingContentDialog } from '@/lib/writing-content-dialog';
import { getWithTimeout, withDeadline } from '@/lib/request-with-timeout.mjs';
import { getAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';
import { renderTipBody, upgradeTipWhenRendererArrives, waitForTipRenderer } from '@/lib/writing-tip-markdown.mjs';
import { writingTipMatchesFilters } from '@/lib/writing-tip-filter.mjs';
import {
  filterPromptBank,
  promptBankDifficulties,
  promptBankDifficultyLabel,
  promptBankFacetCounts,
  promptBankFilterFromUrl,
  promptBankTaskCounts,
  promptBankTopics,
} from '@/lib/writing-prompt-bank-model.mjs';
import {
  clearWritingBootstrapError,
  runWritingBootstrap,
  showWritingBootstrapError,
} from '@/lib/writing-dashboard-bootstrap.mjs';
import type { WritingBootstrapView } from '@/lib/writing-dashboard-bootstrap.mjs';
import {
  clearForeignTask2Outlines,
  clearTask2Outline,
  extractCopiedOutlineText,
  hasMatchingTask2OutlineTips,
  isOutlineCopyPaste,
  isSelfPracticeTask2,
  readTask2Outline,
  shouldCollapseOutlineByDefault,
  writeTask2Outline,
} from '@/lib/writing-task2-outline.mjs';
import { writingGreetingParts, writingStudentCode } from '@/lib/writing-dashboard-student.mjs';
import { buildAssignmentDeadlineHtml, formatWritingDeadline } from '@/lib/writing-assignment-deadline.mjs';
import { writingRoomReturnHref } from '@/lib/writing-exam-room-model.mjs';
import { registerDraftSaver } from '@/lib/auth/draft-savers.mjs';
import { corePlayerRouteRetired } from '@/lib/core-player-affinity.mjs';
import { essayDocxErrorCopy, essayDocxErrorDetail } from '@/lib/essay-docx-error.mjs';
import { CORE_PLAYER_RETIRED_WRITING_MESSAGE, reportRetiredCorePlayerAttempt } from '@/components/core-player-retired-notice';
import {
  clearForeignLocalDrafts,
  clearLocalDraft,
  keepLocalDraft,
  listLocalDrafts,
  localDraftDecision,
  readLocalDraft,
  settleSubmittedLocalDraft,
} from '@/lib/writing-local-draft.mjs';
import { saveDraftRevision, writingDraftQueue } from '@/lib/writing-draft-queue.mjs';
import { createOwnTextMemory, normalizeLineBreaks, selectedText, type OwnTextMemory } from '@/lib/writing-own-text-paste.mjs';
import {
  choiceLine, dropRejectedReceipt, EARLIER_SUBMIT_HOLDS_CREDIT, isArchivedClassError, isClosedByArchive, refusedNotice,
  releaseRefusedReceipt, REOPEN_CHOICE, retainedDraftsHint, showsRetainedDraft, writtenAfterSubmit,
} from '@/lib/writing-submit-conflict.mjs';
import {
  fetchSelfPracticeEligibility,
  openSelfPracticeSession,
  recordSelfPracticePaste,
  refreshQuotaAfterReset,
  renderSelfPracticeBanner,
  saveSelfPracticeDraft,
  submitSelfPracticeFromModal,
  type SelfPracticeEligibility,
  type SelfPracticeModalSession,
  type SelfPracticeUiHooks,
} from './writing-self-practice-behavior';
import { canOpenSelfPractice } from '@/lib/writing-self-practice-model.mjs';
import { removedPromptDrafts } from '@/lib/writing-removed-drafts';
import { renderRemovedDrafts } from './writing-removed-drafts-block';
import { loadTimedStartQuestion, timedStartQuestion } from './writing-timed-start';

/** Trạng thái toàn trang — giữ trong object để cleanup dứt điểm. */
type ModalState = {
  page: PageState;
  assignmentId: string | null;
  accountId: string | null;
  autoSaveTimer: NodeJS.Timeout | null;
  countdownInterval: NodeJS.Timeout | null;
  allowSoftCheck: boolean;
  returnFocus: HTMLElement | null;
  dead: boolean;
  openGeneration: number;
  workspaceReady: boolean;
  admission: ReturnType<typeof createWritingAdmissionController> | null;
  /** EXAMWRITE-0068: the exam-room editor while one is open (flag on); null otherwise. */
  room: { controller: WritingRoomController; root: Root; host: HTMLElement } | null;
  /** The question before a timed assignment starts: being prepared (no dialog yet) or on screen. */
  timedStart: { dialog: { close: () => void } | null; showReady: () => void } | null;
  /** The last piece copied or cut from the essay box while this answer is open. */
  ownText: OwnTextMemory;
  /** `updated_at` of the server draft the textarea text is based on (R119). */
  draftBase: string | null;
  /** An unchosen tab copy must survive while the editor displays different text. */
  draftRecovery: 'offered' | 'receipt_pending' | null;
  /** An unanswered submission holds one of the texts to choose from: a submit at time-up waits for the choice. */
  submitWaitsForChoice: boolean;
  submitAfterChoice: boolean;
  /** The server draft as this page last knew it. */
  serverText: string;
  selfPractice: SelfPracticeModalSession | null;
  composeScratchpad: boolean;
  elapsedInterval: NodeJS.Timeout | null;
};

type PageState = {
  allEssays: any[];
  /** Assignments the loaded list says have no time limit; they open without the timed-start question. */
  untimedAssignmentIds: Set<string>;
  currentFilter: string;
  allTips: any[];
  tipsLoaded: boolean;
  tipFilter: string;
  tipTypeFilter: string;
  allPrompts: any[];
  /** The loaded bank says it is on; off, it lists no prompt and proves nothing about a draft. */
  promptBankEnabled: boolean;
  pbRendered: boolean;
  pbFilter: string;
  // `task` from a hub link, held until the prompts are loaded; null once used.
  pbFilterFromUrl: string | null;
  pbTopicFilter: string;
  pbDifficultyFilter: string;
  selfPractice: SelfPracticeEligibility | null;
  selfPracticeLoading: boolean;
  /** Fires once when today's turns come back (`reset_at`), see `armQuotaReset`. */
  quotaResetTimer: ReturnType<typeof setTimeout> | null;
  onQuotaReset: (() => void) | null;
  writingPermitted: boolean;
  dead: boolean;
  generation: number;
  tipsRequest: number;
  promptRequest: number;
  contentNavigation: ReturnType<typeof createWritingContentDialog> | null;
  dismissedDeliveredIds: Set<string>;
};

type ListenerRegistrar = (el: Element | Document | null, ev: string, fn: any) => void;

// One runtime object per mounted Next page. Earlier parity work correctly made
// every listener share one object, but kept that object at module scope. A
// module singleton can outlive an unmount/remount (or a second React root) and
// leak timers/assignment identity into the new lifecycle. useRef below owns
// this factory result while all helpers still receive the same object.
function createPageState(): PageState {
  return {
    allEssays: [], untimedAssignmentIds: new Set<string>(), currentFilter: 'all', allTips: [], tipsLoaded: false,
    tipFilter: 'all', tipTypeFilter: 'all', allPrompts: [], promptBankEnabled: false, pbRendered: false,
    pbFilter: 'all', pbFilterFromUrl: null, pbTopicFilter: 'all', pbDifficultyFilter: 'all', selfPractice: null, selfPracticeLoading: false, quotaResetTimer: null, onQuotaReset: null, writingPermitted: true, dead: false, generation: 0,
    tipsRequest: 0, promptRequest: 0, contentNavigation: null, dismissedDeliveredIds: new Set<string>(),
  };
}

function createModalState(page: PageState): ModalState {
  return {
    page,
    assignmentId: null, accountId: null, autoSaveTimer: null,
    countdownInterval: null, allowSoftCheck: false, returnFocus: null,
    dead: false, openGeneration: 0, workspaceReady: false, admission: null, room: null, timedStart: null, ownText: createOwnTextMemory(),
    draftBase: null, draftRecovery: null, submitWaitsForChoice: false, submitAfterChoice: false, serverText: '', selfPractice: null, composeScratchpad: false, elapsedInterval: null,
  };
}

/** Status mapping (Sprint 19.1A): 6 backend states → 4 UI states. */
const STATUS_CONFIG: Record<string, { text: string; pill: string; clickable: boolean; pendingList?: boolean }> = {
  pending:   { text: '⏳ Chờ chấm',   pill: 'pill-wait',  clickable: true, pendingList: true },
  submitted: { text: '⏳ Chờ chấm',   pill: 'pill-wait',  clickable: true, pendingList: true },
  grading:   { text: '⏳ Chờ chấm',   pill: 'pill-wait',  clickable: true, pendingList: true },
  graded:    { text: '⏳ Đang duyệt', pill: 'pill-wait',  clickable: true  },
  reviewed:  { text: '⏳ Đang duyệt', pill: 'pill-wait',  clickable: true  },
  delivered: { text: '✓ Đã chấm',    pill: 'pill-green', clickable: true  },
  failed:    { text: 'Chưa chấm được', pill: 'pill-amber', clickable: false },
  flagged:   { text: '⚠ Bị đánh dấu', pill: 'pill-amber', clickable: true  },
};

const PENDING_ESSAYS_LIST_HREF = '/writing/dashboard?tab=essays&filter=pending';

const TASK_LABELS: Record<string, string> = {
  task1_academic: 'Task 1 (Academic)',
  task1_general:  'Task 1 (General)',
  task2:          'Task 2',
};

// Only active assignments reach the card list (loadAssignments filters on
// ACTIVE_ASSIGNMENT_STATES), so these are the only assignment labels a student
// can see. BL-21: the unreachable submitted/graded/delivered labels were
// removed; a returned essay's "Đã chấm" lives in STATUS_CONFIG (W-ASSIGN-STATUS).
const ASSIGNMENT_STATUS: Record<string, { text: string; pill: string }> = {
  pending:     { text: '⏳ Chờ làm',       pill: 'pill-gray'   },
  in_progress: { text: '📝 Đang làm',      pill: 'pill-blue'   },
};

const ACTIVE_ASSIGNMENT_STATES = ['pending', 'in_progress'];

const PASTE_BLOCK_THRESHOLD = 200;
const PASTE_LOG_THRESHOLD = 50;

const TIP_TASK_LABELS: Record<string, string> = {
  task_1: 'Task 1', task_2: 'Task 2', both: 'Cả hai',
};

const TIP_TYPE_LABELS: Record<string, string> = {
  tip: '💡 Mẹo', knowledge: '📖 Kiến thức', sample: '✍️ Bài mẫu', outline: '🗂️ Dàn bài',
};

function writingAssignmentHref(assignmentId: string, affinity?: string | null) {
  if (affinity === 'legacy' || affinity === 'next') {
    return corePlayerUrl('writing_assignment', affinity, { assignment_id: assignmentId });
  }
  return admitCorePlayer('writing_assignment', { assignment_id: assignmentId });
}

const PB_TASK_LABELS: Record<string, string> = {
  task1_academic: 'Task 1 Academic', task1_general: 'Task 1 General', task2: 'Task 2',
};

const $ = (id: string) => document.getElementById(id);
const val = (id: string) => ($(id) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? '';

function escapeHtml(s: any): string {
  if (typeof window !== 'undefined' && window.WC?.escapeHtml) {
    return window.WC.escapeHtml(s);
  }
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => {
    const chars: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return chars[c];
  });
}

function formatDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function formatRelativeTime(iso: string): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (isNaN(t)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (diffSec < 30) return 'vừa xong';
  if (diffSec < 60) return diffSec + ' giây trước';
  if (diffSec < 3600) return Math.floor(diffSec / 60) + ' phút trước';
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + ' giờ trước';
  return formatDate(iso);
}

function formatTimer(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds <= 0) return 'Hết giờ';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
}

function show(id: string) {
  const el = $(id);
  if (el) el.classList.remove('hidden');
}

function hide(id: string) {
  const el = $(id);
  if (el) el.classList.add('hidden');
}

function showTimerToast(message: string) {
  const toast = document.createElement('div');
  toast.className = 'fixed top-4 right-4 z-[60] px-4 py-3 rounded shadow-lg font-medium';
  toast.style.background = '#f59e0b';
  toast.style.color = '#0a1628';
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => { toast.remove(); }, 5000);
}

function isPromptBankAvailable(): boolean {
  const tabBtn = $('tab-prompt-bank') as HTMLButtonElement | null;
  return Boolean(tabBtn && !tabBtn.hidden);
}

function syncPromptBankEntrypoints(available: boolean) {
  const tabBtn = $('tab-prompt-bank') as HTMLButtonElement | null;
  if (tabBtn) tabBtn.hidden = !available;
  const emptyBtn = $('assignments-empty-prompt-bank') as HTMLButtonElement | null;
  if (emptyBtn) {
    emptyBtn.hidden = !available;
    emptyBtn.classList.toggle('hidden', !available);
  }
  const noticePbBtn = $('writing-submit-notice')?.querySelector?.<HTMLButtonElement>(
    '[data-notice-action="prompt-bank"]',
  );
  if (noticePbBtn) {
    noticePbBtn.hidden = !available;
    noticePbBtn.classList.toggle('hidden', !available);
  }
}

function showSubmissionNotice(kind: 'success' | 'warning' | 'error', message: string) {
  const notice = $('writing-submit-notice');
  if (!notice) return;
  notice.className = 'wd-submit-notice is-' + kind;
  notice.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  notice.textContent = '';

  const textEl = document.createElement('p');
  textEl.className = 'wd-submit-notice__text';
  textEl.textContent = message;
  notice.appendChild(textEl);

  if (kind === 'success') {
    const actions = document.createElement('div');
    actions.className = 'wd-notice-actions';

    const grammarLink = document.createElement('a');
    grammarLink.className = 'wd-notice-action';
    grammarLink.href = '/grammar';
    grammarLink.textContent = 'Ôn Grammar Wiki';
    actions.appendChild(grammarLink);

    const pbBtn = document.createElement('button');
    pbBtn.type = 'button';
    pbBtn.className = 'wd-notice-action';
    pbBtn.dataset.noticeAction = 'prompt-bank';
    pbBtn.textContent = 'Chọn từ Kho đề';
    const pbAvailable = isPromptBankAvailable();
    pbBtn.hidden = !pbAvailable;
    pbBtn.classList.toggle('hidden', !pbAvailable);
    pbBtn.addEventListener('click', () => {
      if (!isPromptBankAvailable()) return;
      $('tab-prompt-bank')?.click();
    });
    actions.appendChild(pbBtn);

    notice.appendChild(actions);
  }

  notice.classList.remove('hidden');
}

function hideSubmissionNotice() {
  const notice = $('writing-submit-notice');
  if (!notice) return;
  notice.classList.add('hidden');
  notice.textContent = '';
}

function hideDeliveredNotice() {
  const notice = $('writing-delivered-notice');
  if (!notice) return;
  notice.classList.add('hidden');
  notice.textContent = '';
}

function openDeliveredEssaysFilter(ps: PageState) {
  $('tab-essays')?.click();
  const deliveredBtn = document.querySelector<HTMLElement>('.essay-filter-btn[data-filter="delivered"]');
  if (deliveredBtn) {
    deliveredBtn.click();
    return;
  }
  ps.currentFilter = 'delivered';
  renderEssays(ps.allEssays, ps);
}

function syncDeliveredFeedbackNotice(essays: any[], ps: PageState) {
  const notice = $('writing-delivered-notice');
  if (!notice) return;
  const unviewed = (essays || [])
    .filter((e: any) => Boolean(e?.has_new_feedback) && !e?.is_flagged && (!e?.status || e.status === 'delivered'))
    .slice()
    .sort((a: any, b: any) => String(b?.delivered_at || b?.created_at || '').localeCompare(String(a?.delivered_at || a?.created_at || '')));
  const undismissed = unviewed.filter((e: any) => {
    const id = typeof e?.id === 'string' ? e.id.trim() : '';
    return !id || !ps.dismissedDeliveredIds.has(id);
  });
  if (!undismissed.length) {
    hideDeliveredNotice();
    return;
  }

  const dismissCurrent = () => {
    for (const item of undismissed) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (id) ps.dismissedDeliveredIds.add(id);
    }
    hideDeliveredNotice();
  };

  notice.className = 'wd-submit-notice wd-delivered-notice is-success';
  notice.setAttribute('role', 'status');
  notice.textContent = '';

  const textEl = document.createElement('p');
  textEl.className = 'wd-submit-notice__text';
  if (undismissed.length === 1) {
    const first = undismissed[0];
    const hasBand = first?.overall_band_score != null
      && Number.isFinite(Number(first.overall_band_score));
    textEl.textContent = 'Bạn có 1 bài viết đã được chấm và trả kết quả'
      + (hasBand ? ' (Band ' + String(first.overall_band_score) + ').' : '.');
  } else {
    textEl.textContent = 'Bạn có ' + undismissed.length + ' bài viết mới được chấm và trả kết quả.';
  }
  notice.appendChild(textEl);

  const actions = document.createElement('div');
  actions.className = 'wd-notice-actions';
  const latestId = typeof undismissed[0]?.id === 'string' && undismissed[0].id.trim()
    ? undismissed[0].id.trim()
    : '';

  const buildFilterButton = (label: string) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wd-notice-action';
    btn.textContent = label;
    btn.addEventListener('click', () => {
      dismissCurrent();
      openDeliveredEssaysFilter(ps);
    });
    return btn;
  };

  if (undismissed.length === 1) {
    if (latestId) {
      const resultLink = document.createElement('a');
      resultLink.className = 'wd-notice-action';
      resultLink.href = '/writing/result?essay_id=' + encodeURIComponent(latestId);
      resultLink.textContent = 'Xem kết quả ngay →';
      actions.appendChild(resultLink);
    }
    actions.appendChild(buildFilterButton('Mở danh sách đã chấm'));
  } else {
    actions.appendChild(buildFilterButton('Xem ' + undismissed.length + ' bài đã chấm →'));
    if (latestId) {
      const latestLink = document.createElement('a');
      latestLink.className = 'wd-notice-action';
      latestLink.href = '/writing/result?essay_id=' + encodeURIComponent(latestId);
      latestLink.textContent = 'Mở bài mới nhất';
      actions.appendChild(latestLink);
    }
  }

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'wd-notice-action';
  dismissBtn.textContent = 'Đóng';
  dismissBtn.setAttribute('aria-label', 'Đóng thông báo');
  dismissBtn.addEventListener('click', dismissCurrent);
  actions.appendChild(dismissBtn);

  notice.appendChild(actions);
  notice.classList.remove('hidden');
}

// The submit modal is full-screen, so the page-level notice above sits behind
// it. A blocked paste is reported in the in-modal notice above the textarea
// (where the learner just pasted); it is cleared on every open/close.
function showModalNotice(
  kind: 'success' | 'warning' | 'error',
  message: string,
  links?: { label: string; href: string }[],
) {
  const notice = $('modal-notice');
  if (!notice) return;
  notice.className = 'wd-submit-notice is-' + kind;
  notice.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  notice.textContent = message;
  if (links?.length) {
    // D-324: a way forward under the text (e.g. out of AI credits).
    const actions = document.createElement('div');
    actions.className = 'wd-notice-actions';
    links.forEach((link) => {
      const anchor = document.createElement('a');
      anchor.className = 'wd-notice-action';
      anchor.href = link.href;
      anchor.textContent = link.label;
      actions.appendChild(anchor);
    });
    notice.appendChild(actions);
  }
  notice.classList.remove('hidden');
}

function hideModalNotice() {
  const notice = $('modal-notice');
  if (!notice) return;
  notice.classList.add('hidden');
  notice.textContent = '';
}

// A failed draft save is reported in the modal footer, beside "Lưu bản nháp":
// on a phone the stacked layout puts the textarea (min 24rem) between the
// top of the pane and the button, so a notice above the textarea can be off
// screen exactly when the learner taps Save. Cleared by the next good save.
function showDraftSaveError(message: string) {
  const el = $('modal-save-error');
  if (!el) return;
  el.textContent = message;
  el.classList.remove('hidden');
}

function hideDraftSaveError() {
  const el = $('modal-save-error');
  if (!el) return;
  el.classList.add('hidden');
  el.textContent = '';
}

// R119 (ENROLL-0060 FR-052): the tab-local copy of text the server has not
// acknowledged yet. See lib/writing-local-draft.mjs for the rules.
function draftStorage(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

function outlineStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

function outlineElements() {
  return {
    panel: $('sp-outline-panel') as HTMLDetailsElement | null,
    fields: $('sp-outline-fields'),
    thesis: $('sp-outline-thesis') as HTMLTextAreaElement | null,
    body1: $('sp-outline-body1') as HTMLTextAreaElement | null,
    body2: $('sp-outline-body2') as HTMLTextAreaElement | null,
    samplesLink: $('sp-outline-samples-link') as HTMLAnchorElement | null,
  };
}

function readOutlineDomValues(ms?: ModalState) {
  const { thesis, body1, body2 } = outlineElements();
  return {
    thesis: thesis?.value || '',
    body1: body1?.value || '',
    body2: body2?.value || '',
    hasExternalPaste: Boolean(ms?.selfPractice?.outlineHasExternalPaste),
  };
}

// Every way in and out of an answer comes through here, so what was copied in it is forgotten here too.
function resetOutlinePanel(ms?: ModalState) {
  ms?.ownText.forget();
  const { panel, thesis, body1, body2, samplesLink } = outlineElements();
  if (ms?.selfPractice) {
    ms.selfPractice.lastOutlineCopy = null;
    ms.selfPractice.lastManagedOpen = false;
    ms.selfPractice.outlineHasExternalPaste = false;
  }
  if (panel) {
    panel.classList.add('hidden');
    panel.open = false;
  }
  if (thesis) thesis.value = '';
  if (body1) body1.value = '';
  if (body2) body2.value = '';
  if (samplesLink) samplesLink.classList.add('hidden');
}

function trackOutlineOpen(sp: SelfPracticeModalSession) {
  if (!sp || sp.outlineOpenTracked) return;
  sp.outlineOpenTracked = true;
  try {
    if ((window as any).api?.post) {
      (window as any).api.post('/api/analytics/events', {
        event_name: 'writing_sp_outline_open',
        event_data: {
          session_id: sp.sessionId,
          prompt_id: sp.promptId,
          task_type: 'task2',
        },
      }).catch(() => {});
    }
  } catch {}
}

function updateOutlineSamplesLink(ms: ModalState, sp: SelfPracticeModalSession, isCurrent: () => boolean) {
  const { samplesLink } = outlineElements();
  if (!samplesLink) return;
  if (ms.page.tipsLoaded) {
    samplesLink.classList.toggle('hidden', !hasMatchingTask2OutlineTips(ms.page.allTips));
    return;
  }
  samplesLink.classList.add('hidden');
  void getBrowserJson('/api/writing/tips')
    .then((data) => {
      if (!isCurrent() || ms.page.dead || ms.selfPractice !== sp) return;
      const items = normalizeWritingContentList('tip', data);
      ms.page.allTips = items;
      ms.page.tipsLoaded = true;
      renderTips(ms.page);
      samplesLink.classList.toggle('hidden', !hasMatchingTask2OutlineTips(items));
    })
    .catch(() => {
      if (!isCurrent() || ms.page.dead || ms.selfPractice !== sp) return;
      samplesLink.classList.add('hidden');
    });
}

function isActiveSelfPracticeTask2(ms: ModalState, sp: SelfPracticeModalSession | null = ms.selfPractice): boolean {
  return isSelfPracticeTask2({
    selfPractice: sp,
    assignmentId: ms.assignmentId,
    composeScratchpad: ms.composeScratchpad,
    room: ms.room,
    taskType: sp?.taskType,
    examOnly: sp?.examOnly,
  });
}

function syncOutlinePanel(ms: ModalState, sp: SelfPracticeModalSession, isCurrent: () => boolean) {
  if (!isActiveSelfPracticeTask2(ms, sp)) {
    resetOutlinePanel(ms);
    return;
  }
  const { panel, thesis, body1, body2 } = outlineElements();
  if (!panel) return;
  const saved = readTask2Outline(outlineStorage(), ms.accountId, sp.sessionId);
  sp.outlineHasExternalPaste = Boolean(saved?.hasExternalPaste);
  if (thesis) thesis.value = saved?.thesis || '';
  if (body1) body1.value = saved?.body1 || '';
  if (body2) body2.value = saved?.body2 || '';
  const openByDefault = !shouldCollapseOutlineByDefault(typeof window !== 'undefined' ? window : null);
  sp.lastManagedOpen = openByDefault;
  panel.open = openByDefault;
  panel.classList.remove('hidden');
  updateOutlineSamplesLink(ms, sp, isCurrent);
}

function syncTipFilterChips(ps: PageState) {
  for (const [attribute, value] of [
    ['data-tip-filter', ps.tipFilter],
    ['data-tip-type-filter', ps.tipTypeFilter],
  ]) {
    document.querySelectorAll(`[${attribute}]`).forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute(attribute) === value);
    });
  }
}

const SCRATCHPAD_DRAFT_ID = '__library_compose__';

/** Keeps the textarea text locally; a blank editor keeps nothing. */
function keepModalLocalDraft(ms: ModalState): boolean {
  // The exam-room editor (flag on) keeps its own device copy (exam-room/local-copy); a second copy here would be orphaned.
  const draftTargetId = ms.assignmentId || (ms.composeScratchpad ? SCRATCHPAD_DRAFT_ID : null);
  if (ms.room || ms.dead || !ms.workspaceReady || !draftTargetId || !ms.accountId || ms.draftRecovery) return false;
  const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  const text = textarea ? textarea.value || '' : '';
  const storage = draftStorage();
  if (!text.trim()) {
    clearLocalDraft(storage, ms.accountId, draftTargetId);
    return false;
  }
  // A refused write (too long, quota) keeps the previous copy: it is the best
  // text this tab still holds and may lack only the newest edits. `false` tells
  // the sign-out path nothing new was kept, so no draft is claimed as saved.
  return keepLocalDraft(storage, {
    accountId: ms.accountId, assignmentId: draftTargetId, text, base: ms.draftBase,
  });
}

/**
 * After a server ack: drop the copy if it is that text (unless a pending receipt covers older text), else rebase it.
 * `accountId` is the one the save was made for: the ack may come after the editor closed (item 703).
 */
function settleModalLocalDraft(ms: ModalState, assignmentId: string, savedText: string, updatedAt: unknown, accountId: string | null, sentAt: number) {
  const shown = ms.accountId === accountId && ms.assignmentId === assignmentId;
  if (shown) ms.serverText = savedText;
  (window as any).WritingSubmitReceipt?.draftSaved?.(accountId, assignmentId, savedText, sentAt);
  let base = shown ? ms.draftBase : null;
  if (typeof updatedAt === 'string' && updatedAt) {
    base = updatedAt;
    if (shown) ms.draftBase = updatedAt;
  }
  const storage = draftStorage();
  const pendingReceipt = (window as any).WritingSubmitReceipt?.read?.(accountId, assignmentId);
  const local = readLocalDraft(storage, accountId, assignmentId);
  if (!local) {
    // Nothing is kept again for an account that has left: its copies were cleared.
    if (
      pendingReceipt
      && ms.accountId === accountId
      && pendingReceipt.essayText !== savedText
      && savedText.trim()
      && (!($('modal-essay-textarea')) || ms.assignmentId !== assignmentId || ($('modal-essay-textarea') as HTMLTextAreaElement).value === savedText)
    ) {
      keepLocalDraft(storage, { accountId, assignmentId, text: savedText, base });
    }
    return;
  }
  if (local.text === savedText && (!pendingReceipt || pendingReceipt.essayText === local.text)) {
    clearLocalDraft(storage, accountId, assignmentId);
  } else {
    keepLocalDraft(storage, { accountId, assignmentId, text: local.text, base: base ?? local.base });
  }
}

/** The server draft changed after the local copy: offer it, never apply it silently. */
function offerLocalDraft(ms: ModalState, text: string) {
  const notice = $('modal-notice');
  if (!notice) return;
  showModalNotice(
    'warning',
    'Bài này đã được lưu ở nơi khác sau lần bạn viết trên máy này. Chọn bản bạn muốn tiếp tục sửa.',
  );
  addDraftChoices(ms, notice, [
    { label: 'Dùng bản viết dở trên máy này', pick: (textarea, { accountId, assignmentId }) => {
      dropAnsweredChoiceReceipt(accountId, assignmentId);
      textarea.value = text;
      updateModalWordCount();
      keepModalLocalDraft(ms);
      scheduleModalAutoSave(ms);
    } },
    { label: 'Tiếp tục với bản đã lưu', pick: (_textarea, { accountId, assignmentId }) => {
      dropAnsweredChoiceReceipt(accountId, assignmentId);
      clearLocalDraft(draftStorage(), accountId, assignmentId);
      // An earlier submission may still land and make the server drop its draft.
      if ((window as any).WritingSubmitReceipt?.read(accountId, assignmentId)) keepModalLocalDraft(ms);
    } },
  ]);
}

/** The learner has picked a text (FR-009): the submission that never arrived is given up. */
function dropAnsweredChoiceReceipt(accountId: string, assignmentId: string) {
  const receipts = (window as any).WritingSubmitReceipt;
  if (receipts?.read(accountId, assignmentId)?.textReplaced === false) receipts.remove(accountId, assignmentId);
}

/** WRITING-REOPEN-CHOOSE-1: words written after a submission that never arrived. Nothing is sent before the pick. */
function offerAfterSubmit(ms: ModalState, receipt: any, later: string, laterAt: number | string | null) {
  const notice = $('modal-notice');
  if (!notice) return;
  showModalNotice('warning', '');
  const line = (tag: 'strong' | 'p', content: string) => {
    const el = document.createElement(tag);
    el.textContent = content;
    notice.appendChild(el);
  };
  line('strong', REOPEN_CHOICE.title);
  line('p', REOPEN_CHOICE.intro);
  line('p', choiceLine(REOPEN_CHOICE.later, countWords(later), clockLabel(laterAt)));
  line('p', choiceLine(REOPEN_CHOICE.submitted, countWords(receipt.essayText), clockLabel(receipt.createdAt)));
  line('p', REOPEN_CHOICE.warning);
  const pick = (text: string) => (textarea: HTMLTextAreaElement, { accountId, assignmentId }: { accountId: string; assignmentId: string }) => {
    textarea.value = text;
    updateModalWordCount();
    const onServer = text === ms.serverText;
    if (onServer) clearLocalDraft(draftStorage(), accountId, assignmentId);
    const kept = onServer || keepModalLocalDraft(ms);
    // A tab that cannot keep the submitted words leaves them in the receipt, their only copy.
    if (kept || text === later) (window as any).WritingSubmitReceipt.remove(accountId, assignmentId);
    if (!onServer) scheduleModalAutoSave(ms);
  };
  addDraftChoices(ms, notice, [
    { label: REOPEN_CHOICE.useLater, primary: true, pick: pick(later) },
    { label: REOPEN_CHOICE.useSubmitted, pick: pick(receipt.essayText) },
  ]);
}

type DraftChoice = { label: string; primary?: boolean; pick: (textarea: HTMLTextAreaElement, ids: { accountId: string; assignmentId: string }) => void };

function addDraftChoices(ms: ModalState, notice: HTMLElement, choices: DraftChoice[]) {
  const generation = ms.openGeneration;
  const { accountId, assignmentId } = ms;
  if (!accountId || !assignmentId) return;
  const actions = document.createElement('div');
  actions.className = 'wd-notice-actions';
  choices.forEach(({ label, primary, pick }) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = primary ? 'wd-notice-action is-primary' : 'wd-notice-action';
    button.textContent = label;
    button.addEventListener('click', () => {
      if (button.disabled || ms.dead || !ms.workspaceReady || ms.openGeneration !== generation || ms.draftRecovery !== 'offered'
          || ms.accountId !== accountId || ms.assignmentId !== assignmentId) return;
      const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
      if (!textarea) return;
      ms.draftRecovery = null;
      textarea.readOnly = false;
      $('modal-btn-save')?.classList.remove('hidden');
      $('modal-btn-submit')?.classList.remove('hidden');
      hideModalNotice();
      pick(textarea, { accountId, assignmentId });
      const submitNow = ms.submitAfterChoice;
      ms.submitWaitsForChoice = false;
      ms.submitAfterChoice = false;
      if (submitNow) void submitFromModal(ms, true);
      else textarea.focus();
    });
    actions.appendChild(button);
  });
  notice.appendChild(actions);
}

function statusCode(err: any): number | null {
  const value = Number(err && err.status);
  return Number.isFinite(value) ? value : null;
}

function loadFailureMessage(err: any, fallback: string): string {
  const status = statusCode(err);
  const message = typeof err?.message === 'string' ? err.message.trim() : '';
  // These two list endpoints use 403 for actionable learner-facing
  // explanations (archived profile / not linked / Writing permission). Do not echo
  // arbitrary 4xx/5xx details: validation or transport text may be internal.
  if (status === 403 && message) return message;
  return fallback;
}

function isDefinitiveSubmitRejection(err: any): boolean {
  const status = statusCode(err);
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

async function reconcileSubmission(receipt: any, api: any, requestOptions: Record<string, unknown> = {}): Promise<any | null> {
  const helper = (window as any).WritingSubmitReceipt;
  try {
    const raw = await getWithTimeout(api,
      '/api/writing/my-assignments/' + encodeURIComponent(receipt.assignmentId) +
      '/submission?request_id=' + encodeURIComponent(receipt.requestId),
      { requestOptions }
    );
    const ack = helper?.normalizeAck(raw, receipt.assignmentId);
    if (!ack) throw new Error('Biên nhận nộp bài không khớp assignment.');
    settleSubmittedLocalDraft(draftStorage(), receipt.account, receipt.assignmentId, receipt.essayText);
    helper.remove(receipt.account, receipt.assignmentId);
    return ack;
  } catch (err: any) {
    if (statusCode(err) === 404) return null;
    throw err;
  }
}

const ARCHIVED_CLASS_MESSAGE = 'Lớp đã lưu trữ — bài này không nhận bài nộp mới. Bài và bản nháp của bạn vẫn được giữ.';

/** Opening an assignment was refused (409) while an earlier submission is unanswered; null when there is none. */
function keepPendingReceiptText(accountId: string, assignmentId: string, keepReceipt = false) {
  const receipts = (window as any).WritingSubmitReceipt;
  if (!receipts?.read(accountId, assignmentId)) return null;
  return releaseRefusedReceipt({ storage: draftStorage(), receipts, accountId, assignmentId, keepReceipt });
}

function showNotGradedNotice(acks: any[]) {
  const messages = new Set(acks.map((ack) => ack.message || 'Bài đã nộp nhưng không được chấm.'));
  showSubmissionNotice('warning', [...messages, 'Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.'].join(' '));
}

// The server has these essays. One it will not grade is told as in a normal submit, also among others.
function showReconciledNotice(acks: any[]) {
  const notGraded = acks.filter((ack) => ack.isFlagged);
  if (notGraded.length) showNotGradedNotice(notGraded);
  else showSubmissionNotice('success', 'Đã đối chiếu: bài viết của bạn đã được nộp thành công.');
}

async function reconcilePendingSubmissions(accountId: string, api: any, ms: ModalState) {
  const helper = (window as any).WritingSubmitReceipt;
  const pending = helper?.list(accountId) || [];
  const confirmed: any[] = [];
  let superseded = 0;
  let textKept = false;
  for (const receipt of pending) {
    try {
      const ack = await reconcileSubmission(receipt, api);
      if (ack) confirmed.push(ack);
    } catch (err) {
      if (statusCode(err) === 409) {
        const outcome = releaseRefusedReceipt({
          storage: draftStorage(), receipts: helper, accountId, assignmentId: receipt.assignmentId,
        });
        if (outcome === 'kept') textKept = true;
        superseded += 1;
      }
      // Preserve ambiguous receipts and surface one truthful warning below.
    }
  }
  if (ms.accountId !== accountId) return;
  if (confirmed.length > 0 || superseded > 0) {
    if (confirmed.length > 0) showReconciledNotice(confirmed);
    else {
      showSubmissionNotice(
        'warning',
        refusedNotice('Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại.', textKept ? 'kept' : null)
      );
    }
    await Promise.all([loadAssignments(api, ms), loadEssays(api, ms)]);
  } else if (pending.length > 0) {
    showSubmissionNotice(
      'warning',
      'Có một bài nộp chưa nhận được xác nhận. Mở lại bài để đối chiếu hoặc gửi lại an toàn với cùng mã yêu cầu.'
    );
  }
}

function renderStudent(student: any) {
  const s = student || {};
  // Comma + name are rendered together: a name yields "Chào bạn, <name>", no
  // name yields a clean "Chào bạn" (no dangling comma).
  const { separator, name } = writingGreetingParts(s);
  const sepEl = $('greeting-sep');
  if (sepEl) sepEl.textContent = separator;
  const greetingEl = $('greeting-name');
  if (greetingEl) greetingEl.textContent = name;
  const codeEl = $('student-code');
  if (codeEl) codeEl.textContent = writingStudentCode(s);
  if (s.target_band != null) {
    const bandEl = $('target-band');
    if (bandEl) bandEl.textContent = s.target_band;
    show('target-band-section');
  }
}

function _bandClass(band: any): string {
  const n = parseFloat(band);
  if (isNaN(n)) return 'mid';
  if (n < 5) return 'low';
  if (n < 6) return 'mid';
  if (n < 7) return 'good';
  return 'high';
}

function _filterEssays(essays: any[], filter: string): any[] {
  if (filter === 'delivered') return essays.filter((e) => e.status === 'delivered');
  if (filter === 'pending') {
    return essays.filter((e) => ['grading', 'graded', 'reviewed', 'submitted', 'pending'].includes(e.status));
  }
  if (filter === 'flagged') return essays.filter((e) => !!e.is_flagged);
  return essays;
}

function _updateFilterCounts(essays: any[]) {
  const counts: Record<string, number> = {
    all: essays.length,
    delivered: _filterEssays(essays, 'delivered').length,
    pending: _filterEssays(essays, 'pending').length,
    flagged: _filterEssays(essays, 'flagged').length,
  };
  Object.keys(counts).forEach((k) => {
    const el = $('filter-count-' + k);
    if (el) el.textContent = String(counts[k]);
  });
}

function _tipPreview(md: string): string {
  const t = String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > 140 ? t.slice(0, 140).trim() + '…' : t;
}

function _tipSnippet(t: any): string {
  const td = t.type_data || {};
  if (t.content_type === 'sample') {
    const bits = [];
    if (td.target_band != null) bits.push('Band mục tiêu: ' + td.target_band);
    if (td.word_count != null) bits.push(td.word_count + ' từ');
    return bits.join(' · ') || _tipPreview(t.body_markdown);
  }
  if (t.content_type === 'outline') {
    const s = Array.isArray(td.structure) ? td.structure : [];
    if (s.length && s[0] && s[0].heading) {
      return 'Dàn bài: ' + s.map((i: any) => i.heading).filter(Boolean).slice(0, 4).join(' → ');
    }
    return _tipPreview(t.body_markdown);
  }
  return _tipPreview(t.body_markdown);
}

function renderEssays(essays: any[], ps: PageState) {
  const list = $('essays-list');
  if (!list) return;

  essays = essays || [];
  ps.allEssays = essays;
  _updateFilterCounts(essays);

  if (essays.length === 0) {
    show('empty-state');
    hide('filter-empty-state');
    list.innerHTML = '';
    return;
  }
  hide('empty-state');

  const filtered = _filterEssays(essays, ps.currentFilter);
  if (filtered.length === 0) {
    show('filter-empty-state');
    list.innerHTML = '';
    return;
  }
  hide('filter-empty-state');

  list.innerHTML = filtered.map((e: any) => {
    const status = e.is_flagged ? STATUS_CONFIG.flagged : (STATUS_CONFIG[e.status] || STATUS_CONFIG.pending);
    const task = TASK_LABELS[e.task_type] || 'Bài viết';
    const date = formatDate(e.created_at);
    const clickable = status.clickable;
    const cardHref = clickable
      ? (status.pendingList ? PENDING_ESSAYS_LIST_HREF : '/writing/result?essay_id=' + encodeURIComponent(e.id))
      : '';
    const cardClass = 'essay-card' + (clickable ? ' clickable' : '');
    const openAttrs = clickable ? ' role="link" tabindex="0" data-card-href="' + escapeHtml(cardHref) + '"' : '';
    const arrow = clickable ? '<span class="essay-card__view">Xem →</span>' : '';
    const essayIdAttr = ' data-essay-id="' + escapeHtml(e.id) + '"';

    const isGraded = !e.is_flagged && e.status === 'delivered';
    let bandPill = '';
    if (e.overall_band_score != null && isGraded) {
      const bc = _bandClass(e.overall_band_score);
      bandPill = '<span class="essay-band-pill band-' + bc + '">Band ' + escapeHtml(String(e.overall_band_score)) + '</span>';
    }

    const dlBtn = isGraded
      ? '<button type="button" class="essay-dl-btn"' + essayIdAttr + ' aria-label="Tải bài đã chấm định dạng Word">⬇ .docx</button>'
      : '';

    const newBadge = e.has_new_feedback
      ? '<span class="essay-new-badge" title="Bạn có nhận xét mới chưa xem">Mới</span>'
      : '';
    const spBadge = e.is_self_practice
      ? '<span class="essay-sp-badge" title="Bài tự luyện từ Kho đề">Tự luyện</span>'
      : '';

    const isFailed = !e.is_flagged && e.status === 'failed';
    const showFailedPromptBankAction = isFailed && Boolean(e.is_self_practice) && isPromptBankAvailable();
    const failedNote = isFailed
      ? '<p class="essay-card__failed-note">' +
          (e.is_self_practice
            ? 'Lần chấm này bị lỗi, không phải do bài của bạn. Nếu lượt chấm đã bị tính, hệ thống sẽ hoàn lại. Bạn có thể chọn đề khác trong Kho đề.'
            : 'Lần chấm này bị lỗi, không phải do bài của bạn. Hãy nhắn giáo viên của bạn để được chấm lại.') +
        '</p>' +
        (showFailedPromptBankAction
          ? '<div class="essay-card__failed-actions">' +
              '<button type="button" class="essay-card__failed-action" data-failed-action="prompt-bank">Chọn từ Kho đề</button>' +
            '</div>'
          : '')
      : '';

    const footerLeft = bandPill;
    const hasFooter = footerLeft || dlBtn || arrow;

    return (
      '<div class="' + cardClass + '"' + essayIdAttr + openAttrs + '>' +
        '<div class="flex items-center justify-between gap-3 mb-2">' +
          '<span class="text-xs text-gray-300 font-medium">' + escapeHtml(task) + ' · ' + escapeHtml(date) + '</span>' +
          '<div class="flex items-center gap-1">' +
            spBadge +
            newBadge +
            '<span class="pill ' + status.pill + '">' + escapeHtml(status.text) + '</span>' +
          '</div>' +
        '</div>' +
        '<p class="text-sm text-gray-200 mb-2 line-clamp-2">' + escapeHtml(e.prompt_preview || '') + '</p>' +
        failedNote +
        (hasFooter
          ? '<div class="flex items-center justify-between gap-2 mt-1">' +
              footerLeft +
              '<div class="essay-card__actions">' + dlBtn + arrow + '</div>' +
            '</div>'
          : '') +
      '</div>'
    );
  }).join('');

  attachEssayCardClickListeners();
  attachEssayDownloadListeners();
  attachEssayFailedPromptBankListeners();
}

function attachEssayFailedPromptBankListeners() {
  const buttons = document.querySelectorAll<HTMLButtonElement>('#essays-list .essay-card__failed-action[data-failed-action="prompt-bank"]');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!isPromptBankAvailable()) return;
      $('tab-prompt-bank')?.click();
    });
  });
}

function attachEssayCardClickListeners() {
  const cards = document.querySelectorAll<HTMLElement>('.essay-card.clickable');
  cards.forEach((card) => {
    const goToDetail = () => {
      const targetHref = card.getAttribute('data-card-href');
      if (targetHref && !targetHref.startsWith('/writing/result?')) {
        window.location.href = targetHref;
        return;
      }
      const essayId = card.getAttribute('data-essay-id');
      if (!essayId) return;
      try {
        if (window.api && window.api.post) {
          window.api.post('/api/analytics/events', {
            event_name: 'prompt_view',
            event_data: { essay_id: essayId, source: 'writing-dashboard' },
          }).catch(() => {});
        }
      } catch {}
      window.location.href = targetHref || ('/writing/result?essay_id=' + encodeURIComponent(essayId));
    };
    card.addEventListener('click', goToDetail);
    card.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        goToDetail();
      }
    });
  });
}

async function downloadEssayDocx(essayId: string, btn: HTMLElement | null) {
  if (!essayId) return;
  const orig = btn ? btn.innerHTML : '';
  if (btn) { (btn as any).disabled = true; btn.innerHTML = '⏳'; }
  try {
    const sb = (window as any).getSupabase?.();
    const session = (await sb.auth.getSession()).data.session;
    if (!session) { window.location.href = '/login'; return; }
    const url = (window as any).api.base + '/api/writing/my-essays/' +
      encodeURIComponent(essayId) + '/export.docx';
    const res = await fetch(url, {
      headers: { 'Authorization': 'Bearer ' + session.access_token },
    });
    if (!res.ok) {
      showSubmissionNotice('error', essayDocxErrorCopy(res.status, await essayDocxErrorDetail(res)));
      return;
    }
    const cd = res.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename="([^"]+)"/);
    const filename = m ? m[1] : ('essay_' + essayId + '.docx');
    const blob = await res.blob();
    const dl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = dl; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(dl);
  } catch (err: any) {
    console.error('[writing-dashboard] download failed', err);
    showSubmissionNotice('error', essayDocxErrorCopy(null));
  } finally {
    if (btn) { (btn as any).disabled = false; btn.innerHTML = orig; }
  }
}

function attachEssayDownloadListeners() {
  document.querySelectorAll<HTMLElement>('.essay-dl-btn').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      downloadEssayDocx(btn.getAttribute('data-essay-id') || '', btn);
    });
    btn.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.stopPropagation(); }
    });
  });
}

function wireEssayFilterTabs(ps: PageState, on: ListenerRegistrar) {
  const btns = document.querySelectorAll<HTMLElement>('.essay-filter-btn[data-filter]');
  btns.forEach((btn) => {
    on(btn, 'click', () => {
      const f = btn.getAttribute('data-filter');
      if (f) ps.currentFilter = f;
      btns.forEach((b) => b.classList.toggle('is-active', b === btn));
      renderEssays(ps.allEssays, ps);
    });
  });
}

async function loadTips(api: any, ps: PageState) {
  const generation = ps.generation;
  const request = ++ps.tipsRequest;
  // Every dialog/history reconcile re-reads the list. Keep a rendered list in
  // place meanwhile: hiding it shrinks the page and the browser clamps the
  // learner's scroll position (PC-J431).
  if (!ps.tipsLoaded) {
    hide('tips-empty'); hide('tips-error'); hide('tips-list');
    const loadingEl = $('tips-loading');
    if (loadingEl) loadingEl.classList.remove('hidden');
  }
  try {
    // Không có hạn giờ thì tab "Mẹo viết" đứng ở "Đang tải mẹo…" mãi khi
    // lấy phiên/backend treo — cùng lỗi với hai danh sách ở #1696.
    const controller = new AbortController();
    const data = await withDeadline(getBrowserJson('/api/writing/tips', undefined, controller.signal), {
      message: 'tải quá lâu', onTimeout: () => controller.abort(),
    });
    if (ps.dead || ps.generation !== generation || request !== ps.tipsRequest) return { items: [], enabled: false };
    ps.allTips = normalizeWritingContentList('tip', data);
    ps.tipsLoaded = true;
    hide('tips-loading');
    renderTips(ps);
    return { items: ps.allTips, enabled: true };
  } catch (err: any) {
    if (ps.dead || ps.generation !== generation || request !== ps.tipsRequest) return { items: [], enabled: false };
    ps.allTips = []; ps.tipsLoaded = false;
    hide('tips-loading'); hide('tips-empty'); hide('tips-list');
    const errMsg = $('tips-error-msg');
    if (errMsg) errMsg.textContent = 'Không tải được mẹo viết: ' + ((err && err.message) || 'lỗi không xác định');
    show('tips-error');
    throw err;
  }
}

function renderTips(ps: PageState) {
  const list = $('tips-list');
  if (!list) return;
  hide('tips-loading'); hide('tips-error');

  if (ps.allTips.length === 0) {
    list.innerHTML = '';
    hide('tips-list');
    show('tips-empty');
    return;
  }
  hide('tips-empty');

  const filtered = ps.allTips.filter((t: any) => writingTipMatchesFilters(t, ps.tipFilter, ps.tipTypeFilter));

  if (filtered.length === 0) {
    list.innerHTML = '<div class="wd-empty wd-empty--compact"><p class="wd-empty__hint">Không có nội dung nào cho bộ lọc này.</p></div>';
    show('tips-list');
    return;
  }

  list.innerHTML = filtered.map((t: any) => {
    const ctype = t.content_type || 'tip';
    const typePill = '<span class="tip-card__type tip-card__type--' + escapeHtml(ctype) + '">' +
      escapeHtml(TIP_TYPE_LABELS[ctype] || ctype) + '</span>';
    const taskPill = '<span class="pill pill-wait">' +
      escapeHtml(TIP_TASK_LABELS[t.task_type] || t.task_type) + '</span>';
    const catPill = t.category ? '<span class="tip-card__cat">' + escapeHtml(t.category) + '</span>' : '';
    return (
      '<div class="essay-card tip-card clickable" role="button" aria-haspopup="dialog" tabindex="0"' +
          ' data-tip-id="' + escapeHtml(t.id) + '">' +
        '<div class="flex items-center justify-between gap-3 mb-2">' +
          '<h3 class="tip-card__title font-semibold">' + escapeHtml(t.title || '(Mẹo viết)') + '</h3>' +
          '<div class="flex items-center gap-1 flex-shrink-0 flex-wrap justify-end">' + typePill + catPill + taskPill + '</div>' +
        '</div>' +
        '<p class="tip-card__preview text-sm text-gray-300 line-clamp-2">' + escapeHtml(_tipSnippet(t)) + '</p>' +
        '<div class="flex justify-end mt-2"><span class="essay-card__view">Đọc →</span></div>' +
      '</div>'
    );
  }).join('');
  show('tips-list');

  list.querySelectorAll<HTMLElement>('.tip-card').forEach((card) => {
    const go = () => {
      const id = card.getAttribute('data-tip-id');
      const tip = ps.allTips.find((t: any) => t.id === id);
      openTipModal(tip, ps, card);
    };
    card.addEventListener('click', go);
    card.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); go(); }
    });
  });
}

function wireTipFilterTabs(ps: PageState, on: ListenerRegistrar) {
  [['[data-tip-filter]', 'data-tip-filter', 'task'],
   ['[data-tip-type-filter]', 'data-tip-type-filter', 'type']].forEach((g: any) => {
    const btns = document.querySelectorAll<HTMLElement>(g[0]);
    btns.forEach((btn) => {
      on(btn, 'click', () => {
        if (g[2] === 'task') ps.tipFilter = btn.getAttribute(g[1]) || 'all';
        else ps.tipTypeFilter = btn.getAttribute(g[1]) || 'all';
        btns.forEach((b) => b.classList.toggle('is-active', b === btn));
        renderTips(ps);
      });
    });
  });
}

function openTipModal(tip: any, ps: PageState, card: HTMLElement) {
  if (!tip || !ps.contentNavigation?.activate('tip', tip.id, card)) return;
  const ctype = tip.content_type || 'tip';
  try {
    if (window.api && window.api.post) {
      window.api.post('/api/analytics/events', {
        event_name: 'writing_tip_view',
        event_data: { tip_id: tip.id, content_type: ctype, task_type: tip.task_type },
      }).catch(() => {});
    }
  } catch {}
}

function renderTipModal(tip: any) {
  const ctype = tip.content_type || 'tip';
  const titleEl = $('tip-modal-title');
  if (titleEl) titleEl.textContent = tip.title?.trim() || 'Mẹo viết';
  const meta = [TIP_TYPE_LABELS[ctype] || ctype, TIP_TASK_LABELS[tip.task_type] || tip.task_type];
  if (tip.category) meta.push(tip.category);
  const metaEl = $('tip-modal-meta');
  if (metaEl) metaEl.textContent = meta.join(' · ');

  const td = tip.type_data || {};
  let head = '';
  if (ctype === 'sample') {
    const bits = [];
    if (td.target_band != null) bits.push('🎯 Band mục tiêu: <strong>' + escapeHtml(String(td.target_band)) + '</strong>');
    if (td.word_count != null) bits.push('✏️ Số từ: <strong>' + escapeHtml(String(td.word_count)) + '</strong>');
    if (bits.length) head = '<div class="tip-modal-meta-strip">' + bits.join(' &nbsp;·&nbsp; ') + '</div>';
  } else if (ctype === 'outline' && Array.isArray(td.structure) && td.structure.length) {
    head = '<div class="tip-modal-outline"><ol>' + td.structure.map((s: any) => {
      const pts = Array.isArray(s.points) && s.points.length
        ? '<ul>' + s.points.map((p: any) => '<li>' + escapeHtml(String(p)) + '</li>').join('') + '</ul>'
        : '';
      return '<li><strong>' + escapeHtml(String(s.heading || '')) + '</strong>' + pts + '</li>';
    }).join('') + '</ol></div>';
  }

  // `prepare` đã chờ renderer có hạn; nếu vẫn chưa có thì hiện plaintext đã
  // escape (không bao giờ thân rỗng) và nâng cấp khi script tới muộn.
  const body = renderTipBody(tip.body_markdown, getTipRenderer());
  const bodyEl = $('tip-modal-body');
  if (bodyEl) bodyEl.innerHTML = head + body.html;
  const footerEl = $('tip-modal-footer');
  if (footerEl) { footerEl.classList.add('hidden'); footerEl.replaceChildren(); }
  if ((window as any).lucide && (window as any).lucide.createIcons) (window as any).lucide.createIcons();
  if (!body.markdown) {
    void upgradeTipWhenRendererArrives(getTipRenderer, () => tipModalShowing(tip.id), () => renderTipModal(tip));
  }
}

function getTipRenderer() {
  return (window as any).renderMarkdown;
}

function tipModalShowing(id: string) {
  const modal = $('tip-modal');
  return Boolean(modal && !modal.classList.contains('hidden')
    && modal.dataset.contentKind === 'tip' && modal.dataset.contentId === id
    && modal.dataset.contentState === 'ready');
}

async function loadPromptBank(api: any, ps: PageState, ms?: ModalState) {
  const generation = ps.generation;
  const request = ++ps.promptRequest;
  try {
    const controller = new AbortController();
    const data = await withDeadline(getBrowserJson('/api/writing/prompt-bank', undefined, controller.signal), {
      onTimeout: () => controller.abort(),
    });
    if (ps.dead || ps.generation !== generation || request !== ps.promptRequest) return { items: [], enabled: false };
    ps.allPrompts = normalizeWritingContentList('prompt', data);
    const enabled = Boolean(data && typeof data === 'object' && 'enabled' in data && data.enabled === true);
    ps.promptBankEnabled = enabled;
    syncPromptBankEntrypoints(enabled && ps.allPrompts.length > 0);
    if (ps.allEssays.some((essay: any) => !essay?.is_flagged && essay?.status === 'failed' && essay?.is_self_practice)) {
      renderEssays(ps.allEssays, ps);
    }
    renderPromptBank(ps, ms);
    // An empty bank asks too: its last prompt may have left a draft behind (item 1011).
    if (enabled && !ps.selfPractice && !ps.selfPracticeLoading) {
      void fetchSelfPracticeEligibility($, ps).then((elig) => {
        if (!ps.dead && ps.generation === generation && elig) afterEligibility(ps, ms);
      });
    }
    if (!enabled) {
      const list = $('pb-list');
      if (list) list.textContent = 'Kho đề hiện chưa được bật.';
    }
    return { items: ps.allPrompts, enabled };
  } catch (err) {
    if (ps.dead || ps.generation !== generation || request !== ps.promptRequest) return { items: [], enabled: false };
    ps.allPrompts = []; ps.promptBankEnabled = false; ps.pbRendered = false;
    renderRemovedDrafts($('pb-removed-drafts'), []);
    syncPromptBankEntrypoints(false);
    if (ps.allEssays.some((essay: any) => !essay?.is_flagged && essay?.status === 'failed' && essay?.is_self_practice)) {
      renderEssays(ps.allEssays, ps);
    }
    const list = $('pb-list');
    if (list) list.textContent = 'Không tải được kho đề. Vui lòng thử lại.';
    throw err;
  }
}

function spHooks(): SelfPracticeUiHooks {
  return {
    $,
    escapeHtml,
    statusCode,
    showSubmissionNotice,
    showModalNotice,
    hideModalNotice,
    hideDraftSaveError,
    showDraftSaveError,
    updateModalWordCount,
    applyModalPromptImage,
    closeModal,
    reloadLists: (api, ms) => Promise.all([loadAssignments(api, ms), loadEssays(api, ms)]),
    onEligibilityChange: (targetMs) => {
      if (targetMs?.page && !targetMs.page.dead && targetMs.page.pbRendered) {
        renderPromptBank(targetMs.page, targetMs);
      }
    },
    resetOutlinePanel: (targetMs) => {
      resetOutlinePanel(targetMs);
    },
    syncOutlinePanel: (targetMs, sp, isCurrent) => {
      syncOutlinePanel(targetMs, sp, isCurrent);
    },
    clearOutlineOnSubmit: (targetMs, sp) => {
      clearTask2Outline(outlineStorage(), targetMs?.accountId, sp?.sessionId);
      resetOutlinePanel(targetMs);
    },
    taskLabels: TASK_LABELS,
  };
}

function renderPromptBank(ps: PageState, activeMs?: ModalState) {
  ps.pbRendered = true;
  renderSelfPracticeBanner($, ps.selfPractice);
  const removedDrafts = removedPromptDrafts({
    prompts: ps.allPrompts, enabled: ps.promptBankEnabled, eligibility: ps.selfPractice,
  });
  renderRemovedDrafts($('pb-removed-drafts'), removedDrafts);
  // An empty bank keeps its tab while it still holds a draft: there is no other way to it.
  syncPromptBankEntrypoints(ps.promptBankEnabled && (ps.allPrompts.length > 0 || removedDrafts.length > 0));
  const taskCounts: Record<string, number> = promptBankTaskCounts(ps.allPrompts);
  const topics = promptBankTopics(ps.allPrompts);
  const difficulties = promptBankDifficulties(ps.allPrompts);
  if (ps.pbFilterFromUrl !== null) {
    ps.pbFilter = promptBankFilterFromUrl(ps.pbFilterFromUrl, taskCounts);
    ps.pbFilterFromUrl = null;
    // Drop `task` so a reload does not override the chip picked since then.
    // Keep history.state: it may carry the library marker used by Back.
    const url = new URL(window.location.href);
    url.searchParams.delete('task');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }
  if (ps.pbFilter !== 'all' && !taskCounts[ps.pbFilter]) ps.pbFilter = 'all';
  if (ps.pbTopicFilter !== 'all' && !topics.some((topic) => topic.key === ps.pbTopicFilter)) {
    ps.pbTopicFilter = 'all';
  }
  if (ps.pbDifficultyFilter !== 'all' && !difficulties.some((diff) => diff.key === ps.pbDifficultyFilter)) {
    ps.pbDifficultyFilter = 'all';
  }
  const facetCounts = promptBankFacetCounts(ps.allPrompts, {
    taskType: ps.pbFilter,
    topic: ps.pbTopicFilter,
    difficulty: ps.pbDifficultyFilter,
  });
  document.querySelectorAll<HTMLElement>('[data-pb-filter]').forEach((btn) => {
    const key = btn.getAttribute('data-pb-filter') || 'all';
    const hideTab = key !== 'all' && ps.allPrompts.length > 0 && !taskCounts[key];
    const isActive = key === ps.pbFilter;
    btn.hidden = hideTab;
    btn.classList.toggle('hidden', hideTab);
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });

  const activeEl = typeof document !== 'undefined' && typeof (document.activeElement as HTMLElement | null)?.closest === 'function'
    ? (document.activeElement as HTMLElement)
    : null;

  const topicRow = $('pb-topic-filters');
  const focusedTopic = topicRow && activeEl && typeof topicRow.contains === 'function' && topicRow.contains(activeEl)
    ? activeEl.closest<HTMLElement>('[data-pb-topic]')?.getAttribute('data-pb-topic')
    : null;
  if (topicRow) {
    if (topics.length === 0) {
      topicRow.classList.add('hidden');
      topicRow.replaceChildren();
    } else {
      topicRow.classList.remove('hidden');
      topicRow.innerHTML = '<span class="pb-chip-row__label">Chủ đề</span>'
        + [{ key: 'all', label: 'Tất cả' }, ...topics].map((item) => {
          const isActive = ps.pbTopicFilter === item.key;
          const count = item.key === 'all' ? facetCounts.topics.all : (facetCounts.topics[item.key] || 0);
          const disabledAttr = item.key !== 'all' && !isActive && count === 0 ? ' disabled' : '';
          return '<button type="button" class="essay-filter-btn' + (isActive ? ' is-active' : '') + '"'
            + ' data-pb-topic="' + escapeHtml(item.key) + '"'
            + ' aria-pressed="' + (isActive ? 'true' : 'false') + '"'
            + disabledAttr + '>'
            + '<span class="filter-label">' + escapeHtml(item.label) + '</span></button>';
        }).join('');
      if (focusedTopic != null) {
        const nextBtn = Array.from(topicRow.querySelectorAll<HTMLElement>('[data-pb-topic]'))
          .find((btn) => btn.getAttribute('data-pb-topic') === focusedTopic);
        if (typeof nextBtn?.focus === 'function') nextBtn.focus({ preventScroll: true });
      }
    }
  }

  const diffRow = $('pb-difficulty-filters');
  const focusedDifficulty = diffRow && activeEl && typeof diffRow.contains === 'function' && diffRow.contains(activeEl)
    ? activeEl.closest<HTMLElement>('[data-pb-difficulty]')?.getAttribute('data-pb-difficulty')
    : null;
  if (diffRow) {
    if (difficulties.length === 0) {
      diffRow.classList.add('hidden');
      diffRow.replaceChildren();
    } else {
      diffRow.classList.remove('hidden');
      diffRow.innerHTML = '<span class="pb-chip-row__label">Độ khó</span>'
        + [{ key: 'all', label: 'Tất cả' }, ...difficulties].map((item) => {
          const isActive = ps.pbDifficultyFilter === item.key;
          const count = item.key === 'all' ? facetCounts.difficulties.all : (facetCounts.difficulties[item.key] || 0);
          const disabledAttr = item.key !== 'all' && !isActive && count === 0 ? ' disabled' : '';
          return '<button type="button" class="essay-filter-btn' + (isActive ? ' is-active' : '') + '"'
            + ' data-pb-difficulty="' + escapeHtml(item.key) + '"'
            + ' aria-pressed="' + (isActive ? 'true' : 'false') + '"'
            + disabledAttr + '>'
            + '<span class="filter-label">' + escapeHtml(item.label) + '</span></button>';
        }).join('');
      if (focusedDifficulty != null) {
        const nextBtn = Array.from(diffRow.querySelectorAll<HTMLElement>('[data-pb-difficulty]'))
          .find((btn) => btn.getAttribute('data-pb-difficulty') === focusedDifficulty);
        if (typeof nextBtn?.focus === 'function') nextBtn.focus({ preventScroll: true });
      }
    }
  }

  revealPromptBankChips();

  const list = $('pb-list');
  if (!list) return;
  const filtered = filterPromptBank(ps.allPrompts, {
    taskType: ps.pbFilter,
    topic: ps.pbTopicFilter,
    difficulty: ps.pbDifficultyFilter,
  });
  if (!filtered.length) {
    const hasFacetFilter = ps.pbTopicFilter !== 'all' || ps.pbDifficultyFilter !== 'all';
    if (hasFacetFilter) {
      list.innerHTML = '<div class="wd-empty wd-empty--compact"><p class="wd-empty__hint">Không có đề nào khớp cả ba lựa chọn.</p>'
        + '<button type="button" class="wd-retry-btn" data-pb-clear-facets="1">Bỏ lọc chủ đề và độ khó</button></div>';
      const resetBtn = list.querySelector<HTMLButtonElement>('[data-pb-clear-facets]');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          ps.pbTopicFilter = 'all';
          ps.pbDifficultyFilter = 'all';
          renderPromptBank(ps, activeMs);
          const activeTaskBtn = document.querySelector<HTMLElement>('[data-pb-filter].is-active');
          if (typeof activeTaskBtn?.focus === 'function') activeTaskBtn.focus({ preventScroll: true });
        });
      }
    } else {
      list.innerHTML = '<div class="wd-empty wd-empty--compact"><p class="wd-empty__hint">Không có đề nào trong nhóm này.</p></div>';
    }
    return;
  }
  const sp = ps.selfPractice;
  const canPractice = Boolean(sp && sp.enabled && sp.eligible);
  const activeMap = new Map((sp?.activeSessions || []).map((s: any) => [s.promptId, s]));
  list.innerHTML = filtered.map((p: any) => {
    const taskPill = '<span class="pill pill-wait">' + escapeHtml(PB_TASK_LABELS[p.task_type] || p.task_type) + '</span>';
    const diffLabel = promptBankDifficultyLabel(p.difficulty);
    const diff = diffLabel ? '<span class="tip-card__cat">' + escapeHtml(diffLabel) + '</span>' : '';
    const imgFlag = p.prompt_image_url || p.has_prompt_image ? ' 🖼️' : '';
    const existing = activeMap.get(String(p.id));
    const writeBtn = canPractice
      ? '<button type="button" class="pb-write-btn" data-pb-write-id="' + escapeHtml(p.id) + '"' +
          (!canOpenSelfPractice(sp, p.id) ? ' disabled title="Hôm nay bạn đã viết đủ suất tự luyện"' : '') + '>' +
          (existing ? 'Tiếp tục nháp' : 'Viết đề này') + '</button>'
      : '';
    return (
      '<div class="essay-card tip-card pb-card-wrap">' +
        '<button type="button" class="pb-read-btn clickable" aria-haspopup="dialog"' +
            ' data-pb-id="' + escapeHtml(p.id) + '">' +
          '<div class="flex items-center justify-between gap-3 mb-2">' +
            '<h3 class="tip-card__title font-semibold">' + escapeHtml(p.title || '(Đề bài)') + imgFlag + '</h3>' +
            '<div class="flex items-center gap-1 flex-shrink-0 flex-wrap justify-end">' + diff + taskPill + '</div>' +
          '</div>' +
          '<p class="tip-card__preview text-sm text-gray-300 line-clamp-2">' + escapeHtml(p.prompt_text || '') + '</p>' +
          '<span class="essay-card__view pb-card__read-link">Đọc đề →</span>' +
        '</button>' +
        (writeBtn ? '<div class="pb-card__actions">' + writeBtn + '</div>' : '') +
      '</div>'
    );
  }).join('');

  list.querySelectorAll<HTMLButtonElement>('[data-pb-write-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-pb-write-id');
      if (!id || !activeMs) return;
      void openSelfPracticeSession(id, (window as any).api, activeMs, spHooks(), btn);
    });
  });

  list.querySelectorAll<HTMLButtonElement>('[data-pb-id]').forEach((readBtn) => {
    readBtn.addEventListener('click', () => {
      const id = readBtn.getAttribute('data-pb-id');
      const p = ps.allPrompts.find((x: any) => String(x.id) === id);
      openPromptModal(p, ps, readBtn);
    });
  });
}

function wirePromptFilterTabs(ps: PageState, ms: ModalState, on: ListenerRegistrar) {
  const btns = document.querySelectorAll<HTMLElement>('[data-pb-filter]');
  btns.forEach((btn) => {
    on(btn, 'click', () => {
      ps.pbFilterFromUrl = null;
      ps.pbFilter = btn.getAttribute('data-pb-filter') || 'all';
      btns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      renderPromptBank(ps, ms);
    });
  });
  on($('pb-topic-filters'), 'click', (event: Event) => {
    const target = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-pb-topic]');
    if (!target || target.disabled) return;
    ps.pbTopicFilter = target.getAttribute('data-pb-topic') || 'all';
    renderPromptBank(ps, ms);
  });
  on($('pb-difficulty-filters'), 'click', (event: Event) => {
    const target = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-pb-difficulty]');
    if (!target || target.disabled) return;
    ps.pbDifficultyFilter = target.getAttribute('data-pb-difficulty') || 'all';
    renderPromptBank(ps, ms);
  });
}

function openPromptModal(p: any, ps: PageState, card: HTMLElement) {
  if (!p || !ps.contentNavigation?.activate('prompt', p.id, card)) return;
  try {
    if (window.api && window.api.post) {
      window.api.post('/api/analytics/events', {
        event_name: 'prompt_bank_view',
        event_data: { prompt_id: p.id, task_type: p.task_type },
      }).catch(() => {});
    }
  } catch {}
}

function renderPromptModal(p: any) {
  const titleEl = $('tip-modal-title');
  if (titleEl) titleEl.textContent = p.title?.trim() || 'Đề bài';
  const meta = [PB_TASK_LABELS[p.task_type] || p.task_type];
  const diffLabel = promptBankDifficultyLabel(p.difficulty);
  if (diffLabel) meta.push(diffLabel);
  const metaEl = $('tip-modal-meta');
  if (metaEl) metaEl.textContent = meta.join(' · ');
  // Charts are private: the backend signs them only for a signed-in active
  // account. Say so instead of silently dropping the chart from a Task 1 prompt.
  const img = p.prompt_image_url
    ? '<img src="' + escapeHtml(p.prompt_image_url) + '" alt="Đề Task 1" class="pb-modal-img" />'
    : p.has_prompt_image
      ? '<p class="pb-modal-text text-sm text-gray-400" role="status">Không tải được hình đề. Tải lại trang để thử lại.</p>'
      : '';
  const bodyEl = $('tip-modal-body');
  if (bodyEl) bodyEl.innerHTML = img + '<p class="pb-modal-text">' + escapeHtml(p.prompt_text || '') + '</p>';
  const footerEl = $('tip-modal-footer');
  if (footerEl) {
    footerEl.replaceChildren();
    footerEl.classList.add('hidden');
  }
}

function attachPromptModalSelfPracticeAction(p: any, ms: ModalState) {
  const sp = ms.page.selfPractice;
  const footerEl = $('tip-modal-footer');
  if (!footerEl || !p || !sp || !sp.enabled || !sp.eligible) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pb-write-btn';
  const existing = sp.activeSessions.some((s: any) => s.promptId === String(p.id));
  btn.textContent = existing ? 'Tiếp tục nháp' : 'Viết đề này';
  if (!canOpenSelfPractice(sp, p.id)) {
    btn.disabled = true;
    btn.title = 'Hôm nay bạn đã viết đủ suất tự luyện';
  }
  btn.addEventListener('click', () => {
    ms.page.contentNavigation?.close();
    void openSelfPracticeSession(String(p.id), (window as any).api, ms, spHooks(), btn);
  });
  footerEl.replaceChildren(btn);
  footerEl.classList.remove('hidden');
}

// WR-PROMPT-LINK-ACTIONS-1 (D-343): eligibility can arrive after a prompt
// opened from a link or F5 finished rendering with only "Đóng". Every place
// that fetches eligibility calls this once it lands: it refreshes the bank and
// re-attaches the write button to the open prompt dialog, only while that
// dialog still shows the same ready prompt. The attach replaces the footer, so
// repeated calls never stack buttons.
function afterEligibility(ps: PageState, ms?: ModalState) {
  if (ps.pbRendered) renderPromptBank(ps, ms);
  const modal = $('tip-modal');
  if (!modal || modal.classList.contains('hidden')) return;
  if (modal.dataset.contentKind !== 'prompt' || modal.dataset.contentState !== 'ready') return;
  const id = modal.dataset.contentId;
  const prompt = (ps.allPrompts || []).find((p: any) => String(p?.id) === id);
  if (prompt && ms) attachPromptModalSelfPracticeAction(prompt, ms);
}

function formatDeadline(iso: string | null | undefined): { urgency: string; label: string } | null {
  return formatWritingDeadline(iso);
}

function renderDeadlines(assignments: any[]) {
  const surface = $('deadlines-surface');
  const list = $('deadlines-list');
  if (!surface || !list) return;
  surface.classList.remove('is-loading');
  surface.removeAttribute('aria-busy');

  const withDeadline = (assignments || [])
    // Khối này có tên “sắp đến hạn”. Bài đã quá hạn vẫn xuất hiện ở thẻ bài
    // chính với nhãn quá hạn ở dòng hạn; trộn nó vào đây khiến tiêu đề nói sai.
    .filter((a: any) => {
      if (!a.deadline) return false;
      const deadline = new Date(a.deadline).getTime();
      return Number.isFinite(deadline) && deadline >= Date.now();
    })
    .sort((a: any, b: any) => new Date(a.deadline).getTime() - new Date(b.deadline).getTime());

  if (withDeadline.length === 0) {
    surface.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  surface.classList.remove('hidden');

  list.innerHTML = withDeadline.map((a: any) => {
    const prompt = a.writing_prompts || {};
    const dl = formatDeadline(a.deadline) || { urgency: 'normal', label: '' };
    return (
      '<button type="button" class="wd-deadline-row wd-deadline-row--' + dl.urgency + '"' +
          ' data-assignment-id="' + escapeHtml(a.id) + '"' +
          ' data-renderer-affinity="' + escapeHtml(a.renderer_affinity || '') + '">' +
        '<span class="wd-deadline-row__dot" aria-hidden="true"></span>' +
        '<span class="wd-deadline-row__title">' + escapeHtml(prompt.title || '(Đề bài)') + '</span>' +
        '<span class="wd-deadline-row__when">' + escapeHtml(dl.label) + '</span>' +
      '</button>'
    );
  }).join('');

  list.querySelectorAll<HTMLElement>('.wd-deadline-row').forEach((row) => {
    row.addEventListener('click', () => {
      const id = row.getAttribute('data-assignment-id');
      if (id) window.location.href = writingAssignmentHref(
        id,
        row.getAttribute('data-renderer-affinity'),
      );
    });
  });
}

function buildAssignmentCardHtml(a: any): string {
  const prompt = a.writing_prompts || {};
  const statusKey = a.status || 'pending';
  const statusCfg = ASSIGNMENT_STATUS[statusKey] || ASSIGNMENT_STATUS.pending;
  const taskLabel = TASK_LABELS[prompt.task_type] || 'Bài viết';

  let draftHint = '';
  if (a.has_draft) {
    const rel = a.draft_updated_at ? ' · ' + formatRelativeTime(a.draft_updated_at) : '';
    draftHint = '<p class="text-xs text-gray-400 mb-3">📝 Bản nháp: ' +
      (a.draft_word_count || 0) + ' từ' + escapeHtml(rel) + '</p>';
  }

  const deadlineLine = buildAssignmentDeadlineHtml(a.deadline);

  // `null`: the draft read failed, so do not imply that no draft exists.
  const startLabel = a.has_draft === null ? 'Mở bài' : a.has_draft ? 'Tiếp tục làm bài' : 'Làm bài';

  return (
    '<div class="assignment-card" data-assignment-id="' + escapeHtml(a.id) + '"' +
        ' data-renderer-affinity="' + escapeHtml(a.renderer_affinity || '') + '"' +
        ' data-class-archived="' + (a.class_archived === true ? 'true' : 'false') + '">' +
      '<div class="flex items-start justify-between gap-3 mb-2">' +
        '<div class="min-w-0">' +
          '<h3 class="font-semibold text-gray-100 truncate">' + escapeHtml(prompt.title || '(Đề bài đã xóa)') + '</h3>' +
          '<div class="flex items-center gap-2 mt-1 flex-wrap">' +
            '<span class="pill ' + statusCfg.pill + '">' + escapeHtml(statusCfg.text) + '</span>' +
            '<span class="text-xs text-gray-400">' + escapeHtml(taskLabel) + '</span>' +
            (a.is_timed && a.time_limit_minutes
              ? '<span class="pill pill-timed">⏱️ ' + a.time_limit_minutes + ' phút</span>'
              : '') +
          '</div>' +
        '</div>' +
        deadlineLine +
      '</div>' +
      draftHint +
      '<button type="button" class="btn-start-assignment text-sm px-4 py-2 rounded font-medium">' +
        escapeHtml(startLabel) + ' →' +
      '</button>' +
    '</div>'
  );
}

// The list marks an archived class's card (`data-class-archived`); the modal
// reads that card's give before any claim. Canonical state is the detail GET.
function listedAsArchived(assignmentId: string): boolean {
  const list = $('assignments-list');
  if (!list) return false;
  // Same lookup as the card click handler: button -> closest card.
  return Array.from(list.querySelectorAll<HTMLElement>('.btn-start-assignment')).some((btn) => {
    const card = btn.closest('.assignment-card');
    return !!card && card.getAttribute('data-assignment-id') === assignmentId
      && card.getAttribute('data-class-archived') === 'true';
  });
}

const RETAINED_DRAFTS_ID = 'retained-drafts';

/**
 * H99: unsent Writing text that outlived its assignment (auto-submit while a
 * competing copy was unchosen, or typing after an ambiguous submit). Read-only:
 * it never reopens the submitted assignment. Only this account's copies, only
 * for assignments that are no longer open and have no pending receipt, or whose
 * class was archived before they were handed in.
 */
function renderRetainedDrafts(ms: ModalState, assignments: any[]) {
  document.getElementById(RETAINED_DRAFTS_ID)?.remove();
  const accountId = ms.accountId;
  const list = $('assignments-list');
  if (!accountId || !list?.parentElement) return;
  const helper = (window as any).WritingSubmitReceipt;
  const byId = new Map<string, any>((assignments || []).map((a: any) => [String(a.id), a]));
  const items = listLocalDrafts(draftStorage(), accountId).filter((copy) => {
    if (copy.assignmentId === SCRATCHPAD_DRAFT_ID) return false;
    return showsRetainedDraft(byId.get(copy.assignmentId), Boolean(helper?.read(accountId, copy.assignmentId)));
  });
  if (!items.length) return;

  const panel = document.createElement('section');
  panel.id = RETAINED_DRAFTS_ID;
  panel.className = 'wd-submit-notice is-warning';
  panel.setAttribute('aria-labelledby', 'retained-drafts-title');
  const title = document.createElement('h3');
  title.id = 'retained-drafts-title';
  title.textContent = 'Bản viết dở chưa được nộp';
  panel.appendChild(title);
  const hint = document.createElement('p');
  hint.textContent = retainedDraftsHint(items.some((copy) => isClosedByArchive(byId.get(copy.assignmentId))));
  panel.appendChild(hint);

  items.forEach((copy, index) => {
    const listed = byId.get(copy.assignmentId);
    const block = document.createElement('div');
    block.className = 'wd-retained-draft';
    const label = document.createElement('label');
    label.htmlFor = 'retained-draft-text-' + index;
    label.textContent = (listed && (listed.name || listed.writing_prompts?.title)) || 'Bài đã nộp';
    const area = document.createElement('textarea');
    area.id = 'retained-draft-text-' + index;
    area.readOnly = true;
    area.rows = 6;
    area.value = copy.text;
    const actions = document.createElement('div');
    actions.className = 'wd-notice-actions';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'wd-notice-action';
    copyBtn.textContent = 'Sao chép';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(copy.text);
        status.textContent = 'Đã sao chép.';
      } catch {
        area.focus();
        area.select();
        status.textContent = 'Không sao chép tự động được. Đoạn chữ đã được chọn, hãy nhấn Ctrl+C.';
      }
    });
    const discardBtn = document.createElement('button');
    discardBtn.type = 'button';
    discardBtn.className = 'wd-notice-action';
    discardBtn.textContent = 'Đã sao chép, bỏ bản này';
    discardBtn.addEventListener('click', () => {
      if (ms.accountId !== accountId) return;
      clearLocalDraft(draftStorage(), accountId, copy.assignmentId);
      renderRetainedDrafts(ms, assignments);
      // Keep keyboard focus inside the page flow after the block changed.
      const next = document.querySelector<HTMLElement>('#' + RETAINED_DRAFTS_ID + ' button');
      if (next) { next.focus(); return; }
      const target = $('assignments-list');
      if (target) { target.setAttribute('tabindex', '-1'); target.focus(); }
    });
    actions.append(copyBtn, discardBtn, status);
    block.append(label, area, actions);
    panel.appendChild(block);
  });
  list.parentElement.insertBefore(panel, list);
}

function renderAssignments(assignments: any[], ms: ModalState) {
  const list = $('assignments-list');
  const empty = $('assignments-empty');
  hide('assignments-loading');
  list?.removeAttribute('aria-busy');

  if (!assignments || assignments.length === 0) {
    if (list) list.innerHTML = '';
    if (empty) show('assignments-empty');
    return;
  }
  if (empty) empty.classList.add('hidden');

  const groups: any[] = [];
  const byKey: Record<string, any> = {};
  assignments.forEach((a: any) => {
    const gid = a.assignment_group_id;
    const key = gid ? ('g:' + gid) : ('s:' + a.id);
    if (!byKey[key]) {
      byKey[key] = { grouped: !!gid, name: a.name || null, rows: [] };
      groups.push(byKey[key]);
    }
    byKey[key].rows.push(a);
  });

  if (list) {
    list.innerHTML = groups.map((g: any) => {
      const cards = g.rows.map(buildAssignmentCardHtml).join('');
      if (!g.grouped) return cards;
      const head = '<h3 class="font-semibold text-gray-200 mb-2 mt-1">📚 ' +
        escapeHtml(g.name || 'Bài giao') +
        ' <span class="text-xs text-gray-400">· ' + g.rows.length + ' bài</span></h3>';
      return '<div class="assignment-group">' + head +
        '<div class="space-y-3 pl-1">' + cards + '</div></div>';
    }).join('');

    list.querySelectorAll<HTMLElement>('.btn-start-assignment').forEach((btn) => {
      btn.addEventListener('click', () => {
        const card = btn.closest('.assignment-card');
        if (!card) return;
        const assignmentId = card.getAttribute('data-assignment-id');
        if (assignmentId && ms.accountId) {
          try {
            if (shouldUseWritingAdmission({
              enabled: (window as any).__AVER_RUNTIME_CONFIG__?.writingAdmissionEnabled === true,
              getStorage: () => window.sessionStorage, accountId: ms.accountId, assignmentId,
            })) {
              // Explicit click authorizes creating/reusing an intent. Direct
              // URL loads below only recover an already persisted intent.
              const address = new URL(window.location.href);
              address.searchParams.set('assignment_id', assignmentId);
              window.history.replaceState(null, '', address);
              void openSubmitModal(assignmentId, window as any, (window as any).api, ms);
              return;
            }
          } catch (error: any) {
            showSubmissionNotice('warning', error.message);
            return;
          }
        }
        if (assignmentId) window.location.href = writingAssignmentHref(
          assignmentId,
          card.getAttribute('data-renderer-affinity'),
        );
      });
    });
  }
}

function updateModalWordCount() {
  const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  const wc = countWords(textarea ? textarea.value : '');
  const counter = $('modal-word-counter');
  if (counter) counter.textContent = String(wc);
  const target = Number(textarea?.dataset.wordTarget || 0);
  const targetEl = $('modal-word-target');
  const progressEl = $('modal-word-progress') as HTMLElement | null;
  if (targetEl && target > 0) {
    const remaining = Math.max(0, target - wc);
    targetEl.textContent = remaining > 0
      ? 'Mục tiêu tối thiểu ' + target + ' từ · còn ' + remaining + ' từ'
      : 'Đã đạt mục tiêu tối thiểu ' + target + ' từ';
    targetEl.classList.toggle('is-met', remaining === 0);
  }
  if (progressEl) {
    const progress = target > 0 ? Math.min(100, Math.round((wc / target) * 100)) : 0;
    progressEl.style.width = progress + '%';
    progressEl.classList.toggle('is-met', target > 0 && wc >= target);
  }
}

function scheduleModalAutoSave(ms: ModalState) {
  if (ms.autoSaveTimer) clearTimeout(ms.autoSaveTimer);
  const pendingEl = $('modal-save-pending');
  if (pendingEl) pendingEl.classList.remove('hidden');
  const statusEl = $('modal-save-status');
  if (statusEl) statusEl.classList.add('hidden');
  ms.autoSaveTimer = setTimeout(() => { ms.autoSaveTimer = null; void saveDraft(ms); }, 3000);
}

/** Leaving before the 3 s autosave fires: send what was just typed while the editor is still on the page. */
function flushPendingAutoSave(ms: ModalState, unloading: boolean) {
  if (!ms.autoSaveTimer || ms.dead || !ms.workspaceReady) return;
  if (unloading && !ms.selfPractice) return;
  clearTimeout(ms.autoSaveTimer);
  ms.autoSaveTimer = null;
  if (unloading) void saveSelfPracticeDraft(ms, spHooks(), true);
  else void saveDraft(ms);
}

const DRAFT_SAVE_TIMEOUT_MS = 30_000;

async function saveDraft(ms: ModalState) {
  if (ms.selfPractice) return saveSelfPracticeDraft(ms, spHooks());
  if (ms.composeScratchpad) {
    if (!ms.workspaceReady || ms.dead) return;
    const saved = $('modal-save-status');
    const pending = $('modal-save-pending');
    keepModalLocalDraft(ms);
    if (pending) pending.classList.add('hidden');
    if (saved) {
      saved.textContent = 'Đã lưu bản nháp trên máy';
      saved.classList.remove('hidden');
    }
    hideDraftSaveError();
    return;
  }
  if (!ms.assignmentId || !ms.workspaceReady || ms.dead || ms.draftRecovery) return;
  const generation = ms.openGeneration;
  const assignmentId = ms.assignmentId;
  const accountId = ms.accountId;
  const isCurrent = () => !ms.dead && ms.workspaceReady && ms.openGeneration === generation && ms.assignmentId === assignmentId;
  const pending = $('modal-save-pending');
  const saved = $('modal-save-status');
  const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;

  if (pending) pending.classList.remove('hidden');
  if (saved) saved.classList.add('hidden');

  // The text is taken now: when it has to wait for a running save, the editor
  // may be closed, or show another assignment, by the time it is sent.
  const text = textarea ? textarea.value || '' : '';
  const base = ms.draftBase;
  const sentAt = Date.now();
  const path = '/api/writing/my-assignments/' + encodeURIComponent(assignmentId) + '/draft';
  const acknowledged = (reply: { assignment_id?: string } | null | undefined) => reply?.assignment_id === assignmentId;
  const timeIsUp = (err: any) => String(err?.message || '').indexOf('Hết giờ') !== -1;
  const outcome = await writingDraftQueue.save({
    accountId, assignmentId, text, stops: timeIsUp,
    send: async (draftText: string, previous: any) => {
      // A request that never answers must not hold back every later save.
      const stalled = new AbortController();
      const deadline = setTimeout(() => stalled.abort(), DRAFT_SAVE_TIMEOUT_MS);
      try {
        return await saveDraftRevision({
          text: draftText,
          base: previous?.updated_at ?? base,
          patch: async (body) => {
            const reply: any = await coreOperationRequest({
              accountId, method: 'PATCH', path, input: body, acknowledged,
            }, (headers: Record<string, string>) => (window as any).api.patchWith(path, body, headers, {
              signal: stalled.signal,
              // Never one learner's text on another's session.
              assertSessionOwner: (ownerId: string | null) => {
                if (ownerId !== accountId) throw new Error('Phiên đăng nhập đã thay đổi.');
              },
            }));
            // The browser transport returns null when a displaced session is sent to login.
            if (!acknowledged(reply)) throw new Error('Máy chủ chưa xác nhận bản nháp.');
            return reply;
          },
        });
      } catch (error) {
        throw stalled.signal.aborted ? new Error('máy chủ chưa trả lời') : error;
      } finally {
        clearTimeout(deadline);
      }
    },
  });

  if (outcome.status === 'saved') settleModalLocalDraft(ms, assignmentId, text, outcome.reply?.updated_at, accountId, sentAt);
  if (!isCurrent() || outcome.status === 'replaced') return;
  if (outcome.status === 'failed' && timeIsUp(outcome.error)) {
    if (pending) pending.classList.add('hidden');
    showTimerToast('⏰ Hết giờ — đang nộp bài tự động.');
    await submitFromModal(ms, true);
    return;
  }
  // Newer text is on its way: the line keeps saying so until that save ends.
  if (outcome.status !== 'dropped' && outcome.more) return;
  if (pending) pending.classList.add('hidden');
  if (outcome.status === 'saved') {
    if (saved) saved.classList.remove('hidden');
    // A later successful save supersedes an earlier "draft not saved" error.
    hideDraftSaveError();
    setTimeout(() => { if (isCurrent() && saved) saved.classList.add('hidden'); }, 2000);
  } else if (outcome.status === 'failed') {
    showDraftSaveError('Không lưu được bản nháp: ' + (outcome.error?.message || 'lỗi khi lưu'));
  }
}

function startModalCountdown(ms: ModalState, initialSeconds: number) {
  if (ms.countdownInterval) {
    clearInterval(ms.countdownInterval);
  }

  let remaining = initialSeconds;
  let lastSync = Date.now();
  let warned5min = false;
  const displayEl = $('modal-timer-display') as HTMLElement | null;

  ms.countdownInterval = setInterval(async () => {
    remaining -= 1;
    if (displayEl) displayEl.textContent = formatTimer(remaining);

    if (remaining <= 300 && displayEl && !displayEl.classList.contains('text-red-500')) {
      displayEl.classList.remove('text-amber-400');
      displayEl.classList.add('text-red-500');
    }
    if (!warned5min && remaining <= 300 && remaining > 295) {
      warned5min = true;
      showTimerToast('⚠️ Còn 5 phút!');
    }

    if (remaining <= 0) {
      if (ms.countdownInterval) clearInterval(ms.countdownInterval);
      ms.countdownInterval = null;
      if (!ms.submitWaitsForChoice) showTimerToast('⏰ Hết giờ! Đang nộp bài…');
      await submitFromModal(ms, true);
      return;
    }

    if (Date.now() - lastSync > 30000) {
      lastSync = Date.now();
      try {
        // Chụp id ra biến cục bộ TRƯỚC khi await. Hai lý do, và lý do thứ hai
        // mới là lý do thật: (1) TypeScript không thu hẹp được `string | null`
        // xuyên qua closure bất đồng bộ; (2) modal có thể ĐÃ ĐÓNG trong lúc chờ
        // — đọc `ms.assignmentId` sau await là đọc trạng thái của bài KHÁC.
        const aid = ms.assignmentId;
        if (!aid) return;
        const fresh = await (window as any).api.get(
          '/api/writing/my-assignments/' + encodeURIComponent(aid) + '/timer'
        );
        if (fresh && fresh.is_expired) {
          remaining = 0;
        } else if (fresh && typeof fresh.time_remaining_seconds === 'number') {
          if (Math.abs(fresh.time_remaining_seconds - remaining) > 10) {
            remaining = fresh.time_remaining_seconds;
          }
        }
      } catch (e) {
        console.warn('Timer sync failed:', e);
      }
    }
  }, 1000);
}

/** Copied or cut from the essay box, or from an outline that never took outside text. */
function isOwnWritingText(pasted: string, ms: ModalState): boolean {
  return ms.ownText.owns(pasted)
    || Boolean(ms.selfPractice && isOutlineCopyPaste(normalizeLineBreaks(pasted), ms.selfPractice.lastOutlineCopy, readOutlineDomValues(ms)));
}

function setupAntiPaste(textarea: HTMLTextAreaElement, ms: ModalState, on: ListenerRegistrar) {
  for (const evName of ['copy', 'cut']) on(textarea, evName, () => ms.ownText.remember(textarea));
  on(textarea, 'paste', async (ev: ClipboardEvent) => {
    if (ms.draftRecovery) { ev.preventDefault(); return; }
    const clip = ev.clipboardData || (window as any).clipboardData;
    const pasted = clip ? clip.getData('text') : '';
    const len = (pasted || '').length;
    if (isOwnWritingText(pasted, ms)) return;

    if (len > PASTE_BLOCK_THRESHOLD) {
      ev.preventDefault();
      showModalNotice('warning', 'Không dán được đoạn dài ' + len + ' ký tự. Bạn hãy tự gõ bài.');
      if (ms.selfPractice) {
        recordSelfPracticePaste(ms.selfPractice, { char_count: len, timestamp: new Date().toISOString() });
        return;
      }
      if (ms.assignmentId) {
        try {
          await (window as any).api.post(
            '/api/writing/my-assignments/' + encodeURIComponent(ms.assignmentId) + '/paste-log',
            { char_count: len, blocked: true }
          );
        } catch (e) {
          console.warn('Paste log failed:', e);
        }
      }
      return;
    }

    if (len >= PASTE_LOG_THRESHOLD && ms.selfPractice) {
      recordSelfPracticePaste(ms.selfPractice, { char_count: len, timestamp: new Date().toISOString() });
      return;
    }

    if (len > PASTE_LOG_THRESHOLD && ms.assignmentId) {
      try {
        await (window as any).api.post(
          '/api/writing/my-assignments/' + encodeURIComponent(ms.assignmentId) + '/paste-log',
          { char_count: len, blocked: false }
        );
      } catch (e) {
        console.warn('Paste log failed:', e);
      }
    }
  });
}

let _spellInstance: any = null;
let _spellLoading: any = null;

function loadSpell() {
  if (_spellInstance) return Promise.resolve(_spellInstance);
  if (_spellLoading) return _spellLoading;
  _spellLoading = (async () => {
    // Đường dẫn đi qua BIẾN, không viết thẳng vào `import()`. Bản legacy nạp
    // bằng URL tuyệt đối tới một tệp trong `public/`; nếu viết nguyên văn thì
    // TypeScript đòi phân giải nó lúc biên dịch và báo TS2307 (nó không biết
    // `public/` được phục vụ ở gốc web). Biến giữ nguyên hành vi lúc chạy —
    // trình duyệt vẫn nạp đúng tệp đó — mà không bắt trình biên dịch đoán.
    const spellUrl = '/assets/vendor/nspell.bundle.js';
    const mod: any = await import(/* webpackIgnore: true */ spellUrl);
    const nspell = mod.default || mod;
    const pair = await Promise.all([
      fetch('/assets/dict/en.aff').then((r) => r.text()),
      fetch('/assets/dict/en.dic').then((r) => r.text()),
    ]);
    _spellInstance = nspell(pair[0], pair[1]);
    return _spellInstance;
  })();
  return _spellLoading;
}

async function runSpellCheck(text: string) {
  const spell = await loadSpell();
  const words = (text.match(/[A-Za-z][A-Za-z']*/g) || []);
  const seen: Record<string, boolean> = {};
  const issues: any[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const key = w.toLowerCase();
    if (seen[key]) continue;
    seen[key] = true;
    if (!spell.correct(w)) {
      issues.push({ word: w, suggestions: spell.suggest(w).slice(0, 3) });
      if (issues.length >= 60) break;
    }
  }
  return issues;
}

function showSpellPanel(issues: any[]) {
  const countEl = $('spell-count');
  if (countEl) countEl.textContent = String(issues.length);
  const listEl = $('spell-list');
  if (listEl) {
    listEl.innerHTML = issues.map((it: any) => {
      const sug = (it.suggestions && it.suggestions.length)
        ? '<span class="wd-spell-sug"> → ' + it.suggestions.map(escapeHtml).join(', ') + '</span>'
        : '<span class="wd-spell-sug wd-spell-sug--none"> (không có gợi ý)</span>';
      return '<li class="wd-spell-item"><strong>' + escapeHtml(it.word) + '</strong>' + sug + '</li>';
    }).join('');
  }
  const panel = $('spell-panel');
  if (panel) panel.classList.remove('hidden');
}

function hideSpellPanel() {
  const panel = $('spell-panel');
  if (panel) panel.classList.add('hidden');
}

/** `force` means time is up: no spelling panel, no question. Every other submit asks first. */
async function submitFromModal(ms: ModalState, force: boolean, softCheck?: (text: string) => Promise<any[]>) {
  if (ms.selfPractice) return submitSelfPracticeFromModal(ms, force, spHooks());
  if (!ms.assignmentId || !ms.accountId || !ms.workspaceReady || ms.dead) return;
  if (ms.draftRecovery === 'offered' && !force) return;
  if (ms.submitWaitsForChoice) {
    // Time is up on two texts: the one the learner picks is submitted at once.
    if (!ms.submitAfterChoice) {
      ms.submitAfterChoice = true;
      const line = document.createElement('p');
      line.textContent = REOPEN_CHOICE.timeUp;
      $('modal-notice')?.prepend(line);
    }
    return;
  }
  const assignmentId = ms.assignmentId;
  const accountId = ms.accountId;
  const generation = ms.openGeneration;
  const isCurrent = () => ms.accountId === accountId && ms.assignmentId === assignmentId && !ms.dead && ms.openGeneration === generation;
  const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  const submitBtn = $('modal-btn-submit') as HTMLButtonElement | null;
  let text = textarea ? textarea.value : '';

  // The essay is on its way: a spelling panel left open would ask about it again.
  if (force) hideSpellPanel();

  if (!force && ms.allowSoftCheck) {
    const checkSpell = softCheck ?? runSpellCheck;
    for (let attempt = 0; attempt < 5; attempt++) {
      const checkedText = text;
      let spellIssues: any[] = [];
      try { spellIssues = await checkSpell(checkedText); } catch (e) { spellIssues = []; }
      // Time can run out while the dictionary loads; that submit already owns the essay.
      if (!isCurrent() || submitBtn?.disabled) return;
      const latestText = textarea ? textarea.value : '';
      if (latestText !== checkedText) {
        text = latestText;
        continue;
      }
      if (spellIssues.length) { showSpellPanel(spellIssues); return; }
      break;
    }
  }

  text = textarea ? textarea.value : text;

  if (!force) {
    const question = ungradedEssayWarning(text)?.question
      ?? 'Sau khi nộp bạn không thể chỉnh sửa. Bạn chắc muốn nộp bài?';
    if (!confirm(question)) return;
  }

  text = textarea ? textarea.value : text;
  const helper = (window as any).WritingSubmitReceipt;
  const earlier = helper.read(accountId, assignmentId);
  const receipt = helper.begin(accountId, assignmentId, text, ms.serverText);
  // The text changed after an unanswered submission: that one may still hold the last credit.
  const replacesEarlier = Boolean(earlier) && earlier.requestId !== receipt.requestId && !earlier.textReplaced;
  const saveBtn = $('modal-btn-save') as HTMLButtonElement | null;
  const choiceButtons = ms.draftRecovery === 'offered'
    ? $('modal-notice')?.querySelectorAll<HTMLButtonElement>('.wd-notice-action') : undefined;
  // An expiring timer can submit the displayed server text. Leave an unchosen
  // copy intact and prevent choosing it after this submission was captured.
  choiceButtons?.forEach((button) => { button.disabled = true; });
  if (submitBtn) submitBtn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;

  if (ms.autoSaveTimer) {
    clearTimeout(ms.autoSaveTimer);
    ms.autoSaveTimer = null;
  }

  // From here no draft save may follow the submission (item 703).
  const releaseDrafts = writingDraftQueue.hold(accountId, assignmentId);
  let saveAgain: 'always' | 'if-dropped' | null = null;

  try {
    const raw = await (window as any).api.postWith(
      '/api/writing/my-assignments/' + encodeURIComponent(assignmentId) + '/submit',
      { essay_text: receipt.essayText, request_id: receipt.requestId },
      coreOperationHeaders(receipt.requestId),
    );
    if (!isCurrent()) return;
    const result = helper.normalizeAck(raw, assignmentId);
    if (!result) throw new Error('Phản hồi nộp bài không khớp assignment.');
    // H99: the server acknowledged `receipt.essayText`. Drop the tab copy only
    // when it is that text; anything else stays for the recovery list.
    settleSubmittedLocalDraft(draftStorage(), accountId, assignmentId, receipt.essayText);
    helper.remove(accountId, assignmentId);

    if (ms.countdownInterval) {
      clearInterval(ms.countdownInterval);
      ms.countdownInterval = null;
    }

    if (result.isFlagged) {
      showNotGradedNotice([result]);
    } else if (force) {
      showSubmissionNotice('success', 'Hết giờ. Bài của bạn đã được nộp.');
    } else {
      showSubmissionNotice('success', 'Đã gửi bài thành công! Giáo viên sẽ duyệt và trả bài trong 24–48 tiếng.');
    }

    closeModal(ms);
    await Promise.all([loadAssignments((window as any).api, ms), loadEssays((window as any).api, ms)]);
  } catch (err: any) {
    if (!isCurrent()) return;
    let ack = null;
    try { ack = await reconcileSubmission(receipt, (window as any).api); } catch (_) {}
    if (!isCurrent()) return;
    if (ack) {
      showReconciledNotice([ack]);
      closeModal(ms);
      await Promise.all([loadAssignments((window as any).api, ms), loadEssays((window as any).api, ms)]);
    } else if (statusCode(err) === 409) {
      // Archived class: nothing was submitted, so the receipt stays, as when opening the assignment.
      const archived = isArchivedClassError(err);
      const outcome = releaseRefusedReceipt({
        storage: draftStorage(), receipts: helper, accountId, assignmentId,
        text: textarea ? textarea.value : text, base: ms.draftBase, keepReceipt: archived,
        // The box shows the server text while another copy waits for the learner's choice: that copy stays.
        keepExistingCopy: ms.draftRecovery !== null,
      });
      showSubmissionNotice('warning', archived
        ? err.detail.message || ARCHIVED_CLASS_MESSAGE
        : refusedNotice('Bài đã đổi trạng thái hoặc được nộp ở tab khác. Danh sách đã được đồng bộ lại.', outcome));
      // This browser could not keep the text: the box is its only place, so the editor stays open.
      if (outcome !== 'failed') closeModal(ms);
      await Promise.all([loadAssignments((window as any).api, ms), loadEssays((window as any).api, ms)]);
    } else if (isDefinitiveSubmitRejection(err)) {
      dropRejectedReceipt(helper, receipt, earlier);
      // With an earlier submission still open, this copy outlives the draft save below.
      keepModalLocalDraft(ms);
      const rejection = learnerErrorMessage(err, 'yêu cầu bị từ chối');
      if (statusCode(err) === 402 && replacesEarlier) showSubmissionNotice('error', EARLIER_SUBMIT_HOLDS_CREDIT);
      else if (rejection) showSubmissionNotice('error', 'Không nộp được bài: ' + rejection);
      saveAgain = 'always';
    } else {
      saveAgain = 'if-dropped';
      if (ms.draftRecovery === 'offered') {
        ms.draftRecovery = 'receipt_pending';
        submitBtn?.classList.remove('hidden');
        showPendingReceiptWithLocalDraft();
      }
      showSubmissionNotice(
        'warning',
        'Chưa nhận được xác nhận nộp bài. Nội dung đã được giữ lại; bạn có thể thử lại an toàn hoặc tải lại để đối chiếu.'
      );
    }
  } finally {
    if (isCurrent()) choiceButtons?.forEach((button) => { button.disabled = false; });
    // A successful submit closes the modal and clears assignmentId before
    // finally runs. Re-enable only within the same account lifecycle: a stale
    // callback from the previous account must never mutate the new controls.
    if (ms.accountId === accountId && !ms.dead) {
      if (submitBtn) submitBtn.disabled = false;
      if (saveBtn) saveBtn.disabled = false;
    }
    // The learner goes on editing: the text on screen goes to the server, since
    // the save that was to carry it has been dropped. Not after an expired
    // timer, where every save is refused and would submit again.
    const dropped = releaseDrafts();
    if (saveAgain && !force && isCurrent() && (saveAgain === 'always' || dropped)) void saveDraft(ms);
  }
}

function showPendingReceiptWithLocalDraft() {
  showModalNotice('warning', 'Đang chờ xác nhận lần nộp trước. Bản viết dở trên máy này vẫn được giữ.');
}

function closeModal(ms: ModalState) {
  closeTimedStart(ms);
  if (ms.room) { closeExamRoom(ms); }
  ms.openGeneration = (ms.openGeneration || 0) + 1;
  ms.workspaceReady = false;
  ms.draftRecovery = null;
  ms.submitWaitsForChoice = false;
  ms.admission?.dispose();
  ms.admission = null;
  if (ms.countdownInterval) {
    clearInterval(ms.countdownInterval);
    ms.countdownInterval = null;
  }
  if (ms.elapsedInterval) {
    clearInterval(ms.elapsedInterval);
    ms.elapsedInterval = null;
  }
  if (ms.autoSaveTimer) {
    clearTimeout(ms.autoSaveTimer);
    ms.autoSaveTimer = null;
  }
  const timerBanner = $('modal-timer');
  if (timerBanner) {
    timerBanner.classList.remove('wd-modal-timer--untimed');
    const lbl = timerBanner.querySelector('.wd-modal-timer__label');
    if (lbl) lbl.textContent = 'Bài viết có giới hạn thời gian';
  }
  const modal = $('submit-modal');
  if (modal) modal.classList.add('hidden');
  hideModalNotice();
  hideDraftSaveError();
  // A save still running draws nothing once the editor is closed.
  $('modal-save-pending')?.classList.add('hidden');
  resetOutlinePanel(ms);
  const wasScratchpad = ms.composeScratchpad;
  ms.assignmentId = null;
  ms.selfPractice = null;
  ms.composeScratchpad = false;
  if (wasScratchpad) {
    const submitBtn = $('modal-btn-submit') as HTMLButtonElement | null;
    if (submitBtn) {
      submitBtn.classList.remove('hidden');
      submitBtn.disabled = !ms.page.writingPermitted;
    }
    const saveBtn = $('modal-btn-save') as HTMLButtonElement | null;
    if (saveBtn) {
      saveBtn.classList.remove('hidden');
      saveBtn.disabled = false;
    }
    const saveStatus = $('modal-save-status');
    if (saveStatus) {
      saveStatus.textContent = 'Đã lưu bản nháp';
      saveStatus.classList.add('hidden');
    }
    if (typeof window !== 'undefined' && window.location?.search) {
      const nextParams = new URLSearchParams(window.location.search);
      if (nextParams.has('compose') || nextParams.has('sample')) {
        nextParams.delete('compose');
        nextParams.delete('sample');
        const query = nextParams.toString();
        const nextUrl = window.location.pathname + (query ? `?${query}` : '') + (window.location.hash || '');
        try { window.history.replaceState({}, '', nextUrl); } catch { /* ignore history guard */ }
      }
    }
  }
  const returnFocus = ms.returnFocus;
  ms.returnFocus = null;
  if (returnFocus?.isConnected) returnFocus.focus();
}

/**
 * The learner closes the editor. With the new UI a self-practice draft goes
 * back to the new prompt bank (item 550), but only once the server has it: a
 * failed save stays here, where the old page can still show the prompt.
 */
function closeByLearner(ms: ModalState) {
  const text = ($('modal-essay-textarea') as HTMLTextAreaElement | null)?.value;
  const toBank = Boolean(ms.selfPractice) && learnerV2Enabled(getAuthMeProfile(ms.accountId));
  const saving = text || ms.selfPractice ? saveDraft(ms) : null;
  closeModal(ms);
  if (!toBank || !saving) return;
  const generation = ms.openGeneration;
  void saving.then((saved) => {
    if (saved === true && !ms.dead && ms.openGeneration === generation) window.location.assign('/writing/dashboard?tab=prompt-bank');
  });
}

function openScratchpadComposer(ms: ModalState) {
  ms.admission?.dispose();
  ms.admission = null;
  ms.assignmentId = null;
  ms.selfPractice = null;
  ms.draftBase = null;
  ms.draftRecovery = null;
  ms.submitWaitsForChoice = false;
  ms.allowSoftCheck = false;
  ms.dead = false;
  ms.composeScratchpad = true;
  ms.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (ms.countdownInterval) { clearInterval(ms.countdownInterval); ms.countdownInterval = null; }
  if (ms.elapsedInterval) { clearInterval(ms.elapsedInterval); ms.elapsedInterval = null; }
  if (ms.autoSaveTimer) { clearTimeout(ms.autoSaveTimer); ms.autoSaveTimer = null; }
  ms.openGeneration = (ms.openGeneration || 0) + 1;

  hideSpellPanel();
  hideModalNotice();
  hideDraftSaveError();
  resetOutlinePanel(ms);
  $('modal-timer')?.classList.add('hidden');
  $('modal-instructions')?.classList.add('hidden');
  $('modal-archived')?.classList.add('hidden');
  $('modal-prompt-image')?.classList.add('hidden');
  $('modal-prompt-image-failed')?.classList.add('hidden');
  const learnScratchEl = $('modal-task1-learn');
  if (learnScratchEl) {
    learnScratchEl.hidden = true;
    learnScratchEl.classList.add('hidden');
  }

  const titleEl = $('modal-title');
  if (titleEl) titleEl.textContent = 'Trình soạn bài viết';
  const metaEl = $('modal-prompt-meta');
  if (metaEl) metaEl.textContent = 'Tự viết tự do';
  const promptTitleEl = $('modal-prompt-title');
  if (promptTitleEl) promptTitleEl.textContent = 'Trình soạn mở trống (chưa điền sẵn đề)';
  const promptTextEl = $('modal-prompt-text');
  if (promptTextEl) {
    promptTextEl.textContent = 'Đề của bài mẫu chưa được điền sẵn. Bạn viết nháp ở đây, hoặc đóng hộp này rồi chọn đề trong Bài giao hay Kho đề nếu muốn bài được chấm.';
  }

  const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  const savedLocal = readLocalDraft(draftStorage(), ms.accountId, SCRATCHPAD_DRAFT_ID);
  if (textarea) {
    textarea.value = savedLocal ? savedLocal.text : '';
    textarea.readOnly = false;
    textarea.dataset.wordTarget = '250';
  }
  const saveBtn = $('modal-btn-save') as HTMLButtonElement | null;
  if (saveBtn) {
    saveBtn.classList.remove('hidden');
    saveBtn.disabled = false;
  }
  const submitBtn = $('modal-btn-submit') as HTMLButtonElement | null;
  if (submitBtn) {
    submitBtn.classList.add('hidden');
    submitBtn.disabled = true;
  }

  ms.workspaceReady = true;
  $('modal-loading')?.classList.add('hidden');
  $('modal-content')?.classList.remove('hidden');
  $('submit-modal')?.classList.remove('hidden');
  updateModalWordCount();
  showModalNotice(
    'warning',
    'Đây là bản nháp tự do: không được chấm và chỉ lưu trên trình duyệt này.',
  );
  textarea?.focus();
}

function trapSubmitModalFocus(ev: KeyboardEvent, ms: ModalState) {
  if (ms.room) return;
  if (ev.key !== 'Tab') return;
  const modal = $('submit-modal');
  if (!modal || modal.classList.contains('hidden')) return;
  const focusable = Array.from(modal.querySelectorAll<HTMLElement>(
    'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )).filter((el) => el.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!modal.contains(document.activeElement)) {
    ev.preventDefault();
    (ev.shiftKey ? last : first).focus();
  } else if (ev.shiftKey && document.activeElement === first) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && document.activeElement === last) {
    ev.preventDefault();
    first.focus();
  }
}

// Task 1 charts are private and signed per request. When signing failed the
// backend sends prompt_image_lookup_failed: say so and offer a retry (a
// side-effect-free re-read of the assignment) instead of a chartless prompt.
// Exported for the jsdom regression test only.
export function applyModalPromptImage(prompt: any, ms: Pick<ModalState, 'dead' | 'assignmentId'>, assignmentId: string) {
  const url = prompt?.prompt_image_url || '';
  const failed = !url && prompt?.prompt_image_lookup_failed === true;
  const workspaceEl = $('modal-workspace');
  if (workspaceEl) workspaceEl.classList.toggle('has-prompt-image', !!url);
  const imgEl = $('modal-prompt-image') as HTMLImageElement | null;
  if (imgEl) {
    if (url) {
      imgEl.src = url;
      imgEl.classList.remove('hidden');
    } else {
      imgEl.src = '';
      imgEl.classList.add('hidden');
    }
  }
  const failedEl = $('modal-prompt-image-failed');
  if (failedEl) failedEl.classList.toggle('hidden', !failed);
  const retryBtn = $('modal-prompt-image-retry') as HTMLButtonElement | null;
  if (!retryBtn) return;
  retryBtn.disabled = false;
  retryBtn.onclick = !failed || !assignmentId ? null : async () => {
    retryBtn.disabled = true;
    try {
      const fresh = await window.api.get<any>('/api/writing/my-assignments/' + encodeURIComponent(assignmentId));
      if (ms.dead || ms.assignmentId !== assignmentId) return;
      applyModalPromptImage(fresh?.assignment?.writing_prompts || {}, ms, assignmentId);
    } catch {
      retryBtn.disabled = false;
    }
  };
}

function renderModal(data: any, ms: ModalState, freshTimer: any, readOnly: boolean = false) {
  const assignment = data.assignment || {};
  const prompt = assignment.writing_prompts || {};
  const draft = data.draft || {};
  const timer = freshTimer || data.timer || {};

  ms.allowSoftCheck = !!assignment.allow_soft_check;
  resetOutlinePanel(ms);

  const titleEl = $('modal-title');
  if (titleEl) titleEl.textContent = prompt.title || 'Làm bài';
  const meta = (TASK_LABELS[prompt.task_type] || prompt.task_type || '—') +
    ' · ' + formatDate(assignment.created_at);
  const metaEl = $('modal-prompt-meta');
  if (metaEl) metaEl.textContent = meta;
  const promtTitleEl = $('modal-prompt-title');
  if (promtTitleEl) promtTitleEl.textContent = prompt.title || '';
  const promptTextEl = $('modal-prompt-text');
  if (promptTextEl) promptTextEl.textContent = prompt.prompt_text || '';
  const learnAssignEl = $('modal-task1-learn');
  if (learnAssignEl) {
    learnAssignEl.hidden = true;
    learnAssignEl.classList.add('hidden');
  }

  applyModalPromptImage(prompt, ms, String(assignment.id || ms.assignmentId || ''));

  const instrEl = $('modal-instructions');
  if (assignment.instructions) {
    if (instrEl) instrEl.classList.remove('hidden');
    const instrTextEl = $('modal-instructions-text');
    if (instrTextEl) instrTextEl.textContent = assignment.instructions;
  } else {
    if (instrEl) instrEl.classList.add('hidden');
  }

  // Populate this assignment BEFORE any expired-timer side effect can submit.
  // A pending submission receipt takes precedence over an older server draft.
  const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  // A read-only open (archived class, FR-004) shows the stored draft only.
  const receipt = readOnly ? null : (window as any).WritingSubmitReceipt?.read(ms.accountId, ms.assignmentId);
  // After a refused resubmission the learner's newer words are the draft, not the receipt.
  const pending = receipt?.textReplaced ? null : receipt;
  // R119: text typed here that the server never acknowledged (for example
  // the device was signed out because another device took the session).
  // A pending submit receipt wins; a read-only open shows the server draft.
  ms.draftBase = typeof draft.updated_at === 'string' && draft.updated_at ? draft.updated_at : null;
  const local = readOnly ? null : readLocalDraft(draftStorage(), ms.accountId, ms.assignmentId);
  ms.serverText = typeof draft.draft_text === 'string' ? draft.draft_text : '';
  let localDecision = localDraftDecision(local, draft.draft_text, draft.updated_at);
  // The server still has the draft of that submit: nothing was written elsewhere, though pasting moved its `updated_at`.
  if (localDecision === 'offer' && pending?.baseText === ms.serverText) localDecision = 'restore';
  const restored = localDecision === 'restore' && local ? local.text : ms.serverText;
  // Two texts already have to be chosen from in an offer; that is the only question then (FR-009).
  const chooseAfterSubmit = Boolean(pending) && localDecision !== 'offer'
    && writtenAfterSubmit({ receipt: pending, found: restored, copySavedAt: local?.savedAt ?? null, serverText: ms.serverText });
  const useReceipt = Boolean(pending) && localDecision !== 'offer' && !chooseAfterSubmit;
  ms.submitWaitsForChoice = Boolean(pending) && !useReceipt;
  ms.submitAfterChoice = false;
  if (!receipt && localDecision === 'none' && local) clearLocalDraft(draftStorage(), ms.accountId, ms.assignmentId);
  ms.draftRecovery = localDecision === 'offer' || chooseAfterSubmit ? 'offered'
    : pending && local && pending.essayText !== local.text ? 'receipt_pending' : null;
  if (textarea) {
    textarea.value = useReceipt ? pending.essayText : restored;
    textarea.readOnly = readOnly || ms.draftRecovery !== null;
    textarea.dataset.wordTarget = prompt.task_type === 'task2' ? '250' : '150';
  }
  // workspaceReady gates saveDraft and submitFromModal, so a read-only modal
  // cannot save or submit even if a control is reached.
  ms.workspaceReady = !readOnly;
  updateModalWordCount();
  if (chooseAfterSubmit) {
    offerAfterSubmit(ms, pending, restored, localDecision === 'restore' && local ? local.savedAt : draft.updated_at ?? null);
  } else if (localDecision === 'restore' && !useReceipt) {
    showModalNotice('success', 'Đã khôi phục phần bài bạn viết dở trên máy này. Bài sẽ được lưu lên máy chủ sau vài giây.');
    scheduleModalAutoSave(ms);
  } else if (localDecision === 'offer' && local) {
    offerLocalDraft(ms, local.text);
  } else if (ms.draftRecovery === 'receipt_pending') {
    showPendingReceiptWithLocalDraft();
  }

  const archivedEl = $('modal-archived');
  if (archivedEl) archivedEl.classList.toggle('hidden', !readOnly);
  const saveBtnEl = $('modal-btn-save');
  if (saveBtnEl) saveBtnEl.classList.toggle('hidden', readOnly || ms.draftRecovery !== null);
  const submitBtnEl = $('modal-btn-submit');
  if (submitBtnEl) submitBtnEl.classList.toggle('hidden', readOnly || ms.draftRecovery === 'offered');
  if (readOnly) {
    // No timer, countdown or auto-submit for a read-only give.
    $('modal-timer')?.classList.add('hidden');
    return;
  }

  const bannerEl = $('modal-timer');
  const totalEl = $('modal-timer-total');
  const displayEl = $('modal-timer-display') as HTMLElement | null;
  const isTimed = timer.is_timed && timer.time_limit_minutes;

  if (displayEl) {
    displayEl.classList.remove('text-red-500');
    displayEl.classList.add('text-amber-400');
  }

  if (isTimed) {
    if (bannerEl) bannerEl.classList.remove('hidden');
    if (totalEl) totalEl.textContent = 'Tổng thời gian: ' + timer.time_limit_minutes + ' phút';
    if (timer.is_expired) {
      if (displayEl) displayEl.textContent = 'Hết giờ';
      if (!ms.submitWaitsForChoice) showTimerToast('⏰ Hết giờ — đang nộp bài tự động.');
      submitFromModal(ms, true);
    } else if (typeof timer.time_remaining_seconds === 'number') {
      if (displayEl) displayEl.textContent = formatTimer(timer.time_remaining_seconds);
      startModalCountdown(ms, timer.time_remaining_seconds);
    } else {
      if (displayEl) displayEl.textContent = '—';
    }
  } else {
    if (bannerEl) bannerEl.classList.add('hidden');
  }

}

function writingAdmissionController(ms: ModalState, api: any) {
  if (!ms.admission) {
    const identity = async () => {
      const result = await (window as any).getSupabase().auth.getSession();
      const session = result?.data?.session;
      if (result?.error || !session?.user?.id || ms.dead || session.user.id !== ms.accountId) {
        throw new Error('Phiên đăng nhập đã thay đổi.');
      }
      return session;
    };
    ms.admission = createWritingAdmissionController({
      getAccountId: async () => (await identity()).user.id,
      getStorage: () => window.sessionStorage,
      request: async (method: string, path: string, body: any, accountId: string, signal: AbortSignal) => {
        const session = await identity();
        if (session.user.id !== accountId || signal.aborted) throw new Error('Phiên đăng nhập đã thay đổi.');
        // Use the normal SDK token, pinned to this intent's account even if
        // api.js awaits a different session during a concurrent auth change.
        const headers = { Authorization: `Bearer ${session.access_token}` };
        return method === 'GET'
          ? api.getWith(path, headers, { signal, noRedirect: true })
          : api.postWith(path, body, headers, { signal, noRedirect: true });
      },
    });
  }
  return ms.admission;
}


// ---- EXAMWRITE-0068 T002: exam-room branch (flag `writing`) ----------------
// Same request order as the legacy open below: pending-receipt reconcile,
// archived preview, renderer-affinity, start (or admission), detail read. Only
// the layer that draws and saves differs (writing-exam-room-controller.ts).
// Built on first use, so a page with the flag off never evaluates or downloads any of it.
let writingRoomLazy: ComponentType<{ controller: WritingRoomController }> | null = null;
function writingRoom() {
  writingRoomLazy ||= lazyLegacyRoom<{ controller: WritingRoomController }>(
    async () => (await import('./writing-exam-room')).WritingExamRoom as ComponentType<{ controller: WritingRoomController }>,
  );
  return writingRoomLazy;
}

function retireLegacyEditorIds() {
  const legacy = $('submit-modal');
  if (!legacy || legacy.dataset.examRoomRetired) return;
  legacy.dataset.examRoomRetired = '1';
  // Keep the ids test and write flows know (FR-002) for the room alone while it is open.
  [legacy, ...legacy.querySelectorAll<HTMLElement>('[id]')].forEach((el) => {
    el.dataset.examRoomId = el.id;
    el.removeAttribute('id');
  });
}

/** Self practice still writes in the old editor, so it gets its ids back once the room is gone. */
function restoreLegacyEditorIds() {
  const legacy = document.querySelector<HTMLElement>('[data-exam-room-retired]');
  if (!legacy) return;
  [legacy, ...legacy.querySelectorAll<HTMLElement>('[data-exam-room-id]')].forEach((el) => {
    // The page may have drawn a new editor meanwhile; an id stays on one element only.
    const id = el.dataset.examRoomId;
    if (id && !document.getElementById(id)) el.id = id;
    delete el.dataset.examRoomId;
  });
  delete legacy.dataset.examRoomRetired;
}

/** The room covers the page: the list under it takes no scroll, focus or screen-reader reading meanwhile. */
function setPageBehindRoom(covered: boolean) {
  document.documentElement.style.overflow = covered ? 'hidden' : '';
  document.querySelectorAll<HTMLElement>('main.shell, aver-chrome').forEach((el) => {
    if (covered) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  });
}

function closeExamRoom(ms: ModalState) {
  const room = ms.room;
  if (!room) return;
  const assignmentId = ms.assignmentId;
  ms.room = null;
  ms.assignmentId = null;
  ms.openGeneration += 1;
  ms.workspaceReady = false;
  ms.admission?.dispose();
  ms.admission = null;
  try { room.controller.dispose(); } catch { /* already closed */ }
  room.root.unmount();
  room.host.remove();
  restoreLegacyEditorIds();
  setPageBehindRoom(false);
  // The card opens the room through a page load, so usually nothing had focus before it: go back to the card.
  const opener = ms.returnFocus?.isConnected && ms.returnFocus !== document.body
    ? ms.returnFocus
    : [...document.querySelectorAll<HTMLElement>('.assignment-card')].find((el) => el.dataset.assignmentId === assignmentId)
      ?.querySelector<HTMLElement>('.btn-start-assignment');
  ms.returnFocus = null;
  opener?.focus();
}

/** With the new learner UI on, the page under the room is the old one: name the new screen to leave for. */
function examRoomReturnHref(accountId: string): string | null {
  if (!learnerV2Enabled(getAuthMeProfile(accountId))) return null;
  return writingRoomReturnHref(document.referrer, window.location.origin);
}

async function openExamRoom(assignmentId: string, win: any, api: any, ms: ModalState, allowCreateAdmission: boolean) {
  const accountId = ms.accountId;
  if (!accountId) return;
  // A room is open: never replace it here (its unsaved text would go without the close/keep-copy check of FR-010).
  // Closing it goes through its own Close button; switching assignments inside one room is a later ticket.
  if (ms.room) {
    showSubmissionNotice('warning', 'Bạn đang viết một bài khác. Hãy đóng bài đang mở trước khi mở bài này.');
    return;
  }
  if (ms.assignmentId !== assignmentId) { ms.admission?.dispose(); ms.admission = null; }
  ms.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  ms.assignmentId = assignmentId;
  ms.composeScratchpad = false;
  ms.workspaceReady = false;
  ms.dead = false;
  hideSubmissionNotice();
  resetOutlinePanel(ms);
  const openGeneration = ++ms.openGeneration;
  const isCurrent = () => ms.accountId === accountId && ms.assignmentId === assignmentId && !ms.dead && ms.openGeneration === openGeneration;
  const refreshLists = async () => { await Promise.all([loadAssignments(api, ms), loadEssays(api, ms)]); };

  const host: RoomHost = {
    api, accountId,
    isDead: () => !isCurrent(),
    pageNotice: showSubmissionNotice,
    refreshLists,
    reconcile: (receipt) => reconcileSubmission(receipt, api, { noRedirect: true }),
    runSpellCheck,
    storage: () => { try { return window.localStorage; } catch { return null; } },
    tabStorage: draftStorage,
    returnHref: () => examRoomReturnHref(accountId),
    preflight: async (id) => {
      try {
        const pending = (window as any).WritingSubmitReceipt?.read(accountId, id);
        if (pending) {
          const ack = await reconcileSubmission(pending, api, { noRedirect: true });
          if (!isCurrent()) return { kind: 'done' };
          if (ack) {
            showReconciledNotice([ack]);
            await refreshLists();
            return { kind: 'done' };
          }
        }
        if (listedAsArchived(id)) {
          const preview = await api.getWith('/api/writing/my-assignments/' + encodeURIComponent(id), undefined, { noRedirect: true });
          if (!isCurrent()) return { kind: 'done' };
          if (preview?.assignment?.class_archived === true && preview.assignment.archive_finish_allowed !== true) {
            return { kind: 'archived', data: preview };
          }
        }
        const admission = shouldUseWritingAdmission({
          enabled: win.__AVER_RUNTIME_CONFIG__?.writingAdmissionEnabled === true,
          getStorage: () => window.sessionStorage, accountId, assignmentId: id,
        });
        const claim = await api.postWith('/api/writing/my-assignments/' + encodeURIComponent(id) + '/renderer-affinity',
          { renderer_affinity: 'next' }, undefined, { noRedirect: true });
        if (!isCurrent()) return { kind: 'done' };
        const affinity = claim && claim.renderer_affinity;
        if (affinity !== 'next') {
          if (admission) {
            throw Object.assign(new Error('Phiên làm bài không thuộc trình soạn hiện tại. Mã yêu cầu được giữ; chưa chuyển sang cách bắt đầu khác.'), { writingAdmission: true });
          }
          if (affinity !== 'legacy') throw new Error('Phiên làm bài không có renderer hợp lệ.');
          if (corePlayerRouteRetired('writing_assignment', affinity)) {
            // D-442: the old editor page is gone; stay on this list with the shared notice.
            reportRetiredCorePlayerAttempt('writing_assignment', id);
            showSubmissionNotice('warning', CORE_PLAYER_RETIRED_WRITING_MESSAGE);
            return { kind: 'done' };
          }
          window.location.replace(writingAssignmentHref(id, affinity));
          return { kind: 'done' };
        }
        const startPath = '/api/writing/my-assignments/' + encodeURIComponent(id) + '/start';
        const startResult = admission
          ? await writingAdmissionController(ms, api).enter(accountId, id, { allowCreate: allowCreateAdmission })
          : await coreOperationRequest({
            accountId, method: 'POST', path: startPath, input: {},
            acknowledged: (reply: any) => reply?.started === true && !!reply?.timer,
          }, (headers: Record<string, string>) => api.postWith(startPath, {}, headers, { noRedirect: true }));
        if (!isCurrent()) return { kind: 'done' };
        if (admission && ['submitted', 'graded', 'delivered'].includes(startResult?.timer?.status)) {
          showSubmissionNotice('success', 'Bài đã được nộp. Danh sách đã được đồng bộ lại; không mở lại trình soạn bài.');
          await refreshLists();
          return { kind: 'done' };
        }
        const data = await api.getWith('/api/writing/my-assignments/' + encodeURIComponent(id), undefined, { noRedirect: true });
        if (!isCurrent()) return { kind: 'done' };
        ms.workspaceReady = true;
        return { kind: 'ready', data, timer: startResult ? startResult.timer : null };
      } catch (err: any) {
        if (!isCurrent()) return { kind: 'done' };
        if (err?.writingAdmission) {
          showSubmissionNotice('warning', err.message);
        } else if (isArchivedClassError(err)) {
          keepPendingReceiptText(accountId, id, true);
          showSubmissionNotice('warning', err.detail.message || ARCHIVED_CLASS_MESSAGE);
          await refreshLists();
        } else if (statusCode(err) === 409) {
          const outcome = keepPendingReceiptText(accountId, id);
          showSubmissionNotice('warning', refusedNotice('Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại.', outcome));
          await refreshLists();
        } else {
          showSubmissionNotice('error', 'Không tải được bài: ' + ((err && err.message) || 'không xác định'));
        }
        return { kind: 'done' };
      }
    },
  };

  retireLegacyEditorIds();
  setPageBehindRoom(true);
  const mount = document.createElement('div');
  mount.dataset.writingExamRoomRoot = '';
  document.body.appendChild(mount);
  const root = createRoot(mount);
  const controller = createWritingRoomController(host, assignmentId, (byLearner) => {
    // The room closed itself (saved + closed, submitted, nothing to open).
    if (ms.room?.controller !== controller) return;
    closeExamRoom(ms);
    // A room that closed on its own leaves its reason on this page, so only the learner's own close moves on.
    const href = byLearner ? host.returnHref?.() : null;
    if (href) window.location.assign(href);
  });
  ms.room = { controller, root, host: mount };
  root.render(createElement(Suspense, { fallback: null }, createElement(writingRoom(), { controller })));
  controller.start();
}

function closeTimedStart(ms: ModalState) {
  const asking = ms.timedStart;
  ms.timedStart = null;
  asking?.showReady();
  asking?.dialog?.close();
}

function assignmentStartButton(assignmentId: string): HTMLElement | null {
  const card = Array.from(document.querySelectorAll<HTMLElement>('.assignment-card'))
    .find((el) => el.getAttribute('data-assignment-id') === assignmentId);
  return card?.querySelector<HTMLElement>('.btn-start-assignment') ?? null;
}

/** "Đang mở bài…" on the card while the assignment is read, so a slow network does not look like a dead button. */
function showAssignmentOpening(assignmentId: string): () => void {
  const button = assignmentStartButton(assignmentId);
  if (!button) return () => {};
  const label = button.textContent;
  button.textContent = 'Đang mở bài…';
  button.setAttribute('aria-busy', 'true');
  let busy = true;
  return () => {
    if (!busy) return;
    busy = false;
    button.textContent = label;
    button.removeAttribute('aria-busy');
  };
}

/** "Để sau": a reload must not ask again. Everything else in the address and the history entry stays. */
function forgetRequestedAssignment(assignmentId: string) {
  const url = new URL(window.location.href);
  if (url.searchParams.get('assignment_id') === assignmentId) {
    url.searchParams.delete('assignment_id');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }
  assignmentStartButton(assignmentId)?.focus();
}

/** The one way into an assignment: a timed one that has not started asks first (FR-001), then the editor opens. */
async function openSubmitModal(
  assignmentId: string,
  win: any,
  api: any,
  ms: ModalState,
  allowCreateAdmission = true,
) {
  closeTimedStart(ms);
  const accountId = ms.accountId;
  // Straight in, with the same requests as before: no time limit, a submit still to reconcile,
  // or a room already open (it answers itself).
  if (!accountId || ms.room || ms.page.untimedAssignmentIds.has(assignmentId)
    || (window as any).WritingSubmitReceipt?.read(accountId, assignmentId)) {
    return openAssignmentEditor(assignmentId, win, api, ms, allowCreateAdmission);
  }

  const asking: NonNullable<ModalState['timedStart']> = { dialog: null, showReady: showAssignmentOpening(assignmentId) };
  ms.timedStart = asking;
  const { openGeneration } = ms;
  const isCurrent = () => ms.timedStart === asking && ms.accountId === accountId && ms.openGeneration === openGeneration;
  let question;
  let show;
  try {
    // The list can be old: only the assignment itself tells whether the clock already runs.
    const detail: any = await getWithTimeout(api, '/api/writing/my-assignments/' + encodeURIComponent(assignmentId));
    if (!isCurrent()) return;
    if (!detail?.assignment) throw new Error('không có dữ liệu bài');
    question = timedStartQuestion(detail);
    show = question ? await loadTimedStartQuestion() : null;
    if (!isCurrent()) return;
  } catch (err: any) {
    if (!isCurrent()) return;
    ms.timedStart = null;
    showSubmissionNotice('error', 'Không tải được bài: ' + ((err && err.message) || 'không xác định'));
    return;
  } finally {
    asking.showReady();
  }
  if (!question || !show) {
    ms.timedStart = null;
    return openAssignmentEditor(assignmentId, win, api, ms, allowCreateAdmission);
  }
  asking.dialog = show(question, {
    onStart: () => {
      if (!isCurrent()) return;
      ms.timedStart = null;
      // The press is the learner's own action, so it may create the admission a bare URL may not.
      void openAssignmentEditor(assignmentId, win, api, ms, true);
    },
    onLater: () => {
      if (!isCurrent()) return;
      ms.timedStart = null;
      forgetRequestedAssignment(assignmentId);
    },
  });
}

async function openAssignmentEditor(
  assignmentId: string,
  win: any,
  api: any,
  ms: ModalState,
  allowCreateAdmission: boolean,
) {
  // EXAMWRITE-0068 FR-001: the single fork. Flag off → everything below, unchanged.
  if (examRoomEnabled('writing')) return openExamRoom(assignmentId, win, api, ms, allowCreateAdmission);
  if (ms.assignmentId !== assignmentId) {
    ms.admission?.dispose();
    ms.admission = null;
  }
  ms.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  ms.assignmentId = assignmentId;
  ms.composeScratchpad = false;
  ms.workspaceReady = false;
  ms.draftRecovery = null;
  ms.submitWaitsForChoice = false;
  hideSpellPanel();
  // The same modal is reused for inline card entry. Hidden text from a previous
  // assignment is not a draft for this one; persistent receipts remain intact.
  const staleTextarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
  if (staleTextarea) staleTextarea.value = '';
  hideModalNotice();
  hideDraftSaveError();
  resetOutlinePanel(ms);
  ms.allowSoftCheck = false;
  ms.dead = false;
  const accountId = ms.accountId;
  if (!accountId) return;
  const openGeneration = ++ms.openGeneration;
  const isCurrent = () => ms.accountId === accountId && ms.assignmentId === assignmentId && !ms.dead && ms.openGeneration === openGeneration;

  const modal = $('submit-modal');
  if (modal) modal.classList.remove('hidden');
  const initialFocus = $('modal-close') as HTMLButtonElement | null;
  initialFocus?.focus();
  const loadingEl = $('modal-loading');
  if (loadingEl) loadingEl.classList.remove('hidden');
  const contentEl = $('modal-content');
  if (contentEl) contentEl.classList.add('hidden');

  try {
    const pending = (window as any).WritingSubmitReceipt?.read(accountId, assignmentId);
    if (pending) {
      const ack = await reconcileSubmission(pending, api);
      if (!isCurrent()) return;
      if (ack) {
        showReconciledNotice([ack]);
        closeModal(ms);
        await Promise.all([loadAssignments(api, ms), loadEssays(api, ms)]);
        return;
      }
    }
    // Archived class (CLASSARCHIVE-0030 FR-004, ui-states.md): a card the list
    // marks archived is read first, with no claim or start, so its stored draft
    // stays visible. The canonical detail decides. A card that is no longer
    // archived falls through unchanged; an archive that lands after this read is
    // refused by the 409 branch below.
    if (listedAsArchived(assignmentId)) {
      const preview = await api.get(
        '/api/writing/my-assignments/' + encodeURIComponent(assignmentId)
      );
      if (!isCurrent()) return;
      if (preview?.assignment?.class_archived === true && preview.assignment.archive_finish_allowed !== true) {
        renderModal(preview, ms, null, true);
        if (loadingEl) loadingEl.classList.add('hidden');
        if (contentEl) contentEl.classList.remove('hidden');
        return;
      }
    }
    const admission = shouldUseWritingAdmission({
      enabled: win.__AVER_RUNTIME_CONFIG__?.writingAdmissionEnabled === true,
      getStorage: () => window.sessionStorage, accountId, assignmentId,
    });
    const claim = await api.post(
      '/api/writing/my-assignments/' + encodeURIComponent(assignmentId) + '/renderer-affinity',
      { renderer_affinity: 'next' },
    );
    if (!isCurrent()) return;
    const affinity = claim && claim.renderer_affinity;
    if (affinity !== 'next') {
      if (admission) {
        throw Object.assign(new Error('Phiên làm bài không thuộc trình soạn hiện tại. Mã yêu cầu được giữ; chưa chuyển sang cách bắt đầu khác.'), { writingAdmission: true });
      }
      if (affinity !== 'legacy') throw new Error('Phiên làm bài không có renderer hợp lệ.');
      if (corePlayerRouteRetired('writing_assignment', affinity)) {
        // D-442: the old editor page is gone; stay on this list with the shared notice.
        reportRetiredCorePlayerAttempt('writing_assignment', assignmentId);
        closeModal(ms);
        showSubmissionNotice('warning', CORE_PLAYER_RETIRED_WRITING_MESSAGE);
        return;
      }
      window.location.replace(writingAssignmentHref(assignmentId, affinity));
      return;
    }
    const startPath = '/api/writing/my-assignments/' + encodeURIComponent(assignmentId) + '/start';
    const startResult = admission
      ? await writingAdmissionController(ms, api).enter(accountId, assignmentId, { allowCreate: allowCreateAdmission })
      : await coreOperationRequest({
        accountId, method: 'POST', path: startPath, input: {},
        acknowledged: (reply: any) => reply?.started === true && !!reply?.timer,
      }, (headers: Record<string, string>) => api.postWith(startPath, {}, headers));
    if (!isCurrent()) return;
    if (admission && ['submitted', 'graded', 'delivered'].includes(startResult?.timer?.status)) {
      showSubmissionNotice('success', 'Bài đã được nộp. Danh sách đã được đồng bộ lại; không mở lại trình soạn bài.');
      closeModal(ms);
      await Promise.all([loadAssignments(api, ms), loadEssays(api, ms)]);
      return;
    }
    // A save left from the last opening is still going out: read the draft after
    // it, or this learner's own text would come back as "saved elsewhere".
    await writingDraftQueue.idle(accountId, assignmentId, 5000);
    if (!isCurrent()) return;
    const data = await api.get(
      '/api/writing/my-assignments/' + encodeURIComponent(assignmentId)
    );
    if (!isCurrent()) return;
    if (loadingEl) loadingEl.classList.add('hidden');
    if (contentEl) contentEl.classList.remove('hidden');
    renderModal(data, ms, startResult ? startResult.timer : null);
    // A question about two texts comes first: on a phone the focused box would scroll it off the screen.
    const choice = ms.draftRecovery === 'offered' ? modal?.querySelector<HTMLElement>('#modal-notice .wd-notice-action') : null;
    (choice ?? $('modal-essay-textarea'))?.focus();
  } catch (err: any) {
    if (!isCurrent()) return;
    if (err?.writingAdmission) {
      // A baseline/admission conflict is NOT a submission acknowledgment and
      // must never discard a pending WritingSubmitReceipt or learner text.
      showSubmissionNotice('warning', err.message);
    } else if (isArchivedClassError(err)) {
      // Archived after the read: nothing was written. The receipt is not a
      // submission, so it is kept and the learner is told why.
      keepPendingReceiptText(accountId, assignmentId, true);
      showSubmissionNotice('warning', err.detail.message || ARCHIVED_CLASS_MESSAGE);
      await Promise.all([loadAssignments(api, ms), loadEssays(api, ms)]);
    } else if (statusCode(err) === 409) {
      const outcome = keepPendingReceiptText(accountId, assignmentId);
      showSubmissionNotice('warning', refusedNotice('Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại.', outcome));
      await Promise.all([loadAssignments(api, ms), loadEssays(api, ms)]);
    } else {
      showSubmissionNotice('error', 'Không tải được bài: ' + ((err && err.message) || 'không xác định'));
    }
    closeModal(ms);
  }
}

// `false` = lần đọc thất bại/hết giờ mà học viên có thể "Thử lại"; bootstrap
// dùng nó để hiện hộp lỗi cấp trang. 403 là câu trả lời THẬT của backend (chưa
// liên kết / chưa có quyền Writing) — đã hiện nội tuyến, không phải lỗi tạm.
async function loadAssignments(api: any, ms: ModalState): Promise<boolean> {
  const ps = ms.page;
  const generation = ps.generation;
  try {
    // Hạn giờ phía client: fetch không tự timeout, nên backend treo sẽ để tab
    // kẹt ở "Đang tải…" mãi mãi. Hết giờ → lỗi rõ ràng, có thể thử lại.
    const data: any = await getWithTimeout(api, '/api/writing/my-assignments');
    if (ps.dead || ps.generation !== generation) return true;
    // `null` = 204/thân rỗng, hoặc api.js đang chuyển về /login sau 401. Trước
    // đây nhánh này `return` để danh sách giữ "Đang tải…" mãi mãi.
    if (!data) throw new Error('empty response');
    if (data.student) renderStudent(data.student);

    const all = data.assignments || [];
    ps.untimedAssignmentIds = new Set(all.filter((a: any) => !a.is_timed).map((a: any) => String(a.id)));
    const active = all.filter((a: any) => ACTIVE_ASSIGNMENT_STATES.includes(a.status));

    const countEl = $('assignments-count');
    if (countEl) countEl.textContent = active.length ? '(' + active.length + ')' : '';

    renderDeadlines(active);
    renderAssignments(active, ms);
    renderRetainedDrafts(ms, all);
    return true;
  } catch (err: any) {
    if (ps.dead || ps.generation !== generation) return true;
    // A failed read proves nothing about which assignments are still open.
    document.getElementById(RETAINED_DRAFTS_ID)?.remove();
    const list = $('assignments-list');
    hide('deadlines-surface');
    hide('assignments-loading');
    list?.removeAttribute('aria-busy');
    if (list) {
      list.innerHTML = isWritingUnassignedProfileError(err)
        ? renderWritingUnassignedProfileHtml(escapeHtml)
        : '<div class="wd-inline-error">' + escapeHtml(
            err?.timeout ? err.message : loadFailureMessage(
              err,
              'Không tải được bài giao. Vui lòng thử lại.',
            )) + '</div>';
    }
    return statusCode(err) === 403;
  }
}

async function loadEssays(api: any, ms: ModalState): Promise<boolean> {
  const ps = ms.page;
  const generation = ps.generation;
  try {
    // Cùng lý do với loadAssignments: hạn giờ để không treo vô hạn.
    const data: any = await getWithTimeout(api, '/api/writing/my-essays');
    if (ps.dead || ps.generation !== generation) return true;
    if (!data) throw new Error('empty response');
    if (data.student) renderStudent(data.student);
    const essays = data.essays || [];
    renderEssays(essays, ps);
    const countEl = $('essays-count');
    const n = essays.length;
    if (countEl) countEl.textContent = n ? '(' + n + ')' : '';
    const newBadgeEl = $('essays-new-badge');
    if (newBadgeEl) {
      const newCount = essays.filter((e: any) => Boolean(e?.has_new_feedback)).length;
      newBadgeEl.textContent = newCount ? newCount + ' mới' : '';
      newBadgeEl.classList.toggle('hidden', newCount === 0);
    }
    syncDeliveredFeedbackNotice(essays, ps);
    return true;
  } catch (err: any) {
    if (ps.dead || ps.generation !== generation) return true;
    const newBadgeEl = $('essays-new-badge');
    if (newBadgeEl) {
      newBadgeEl.textContent = '';
      newBadgeEl.classList.add('hidden');
    }
    hideDeliveredNotice();
    const list = $('essays-list');
    if (list) {
      list.innerHTML = isWritingUnassignedProfileError(err)
        ? renderWritingUnassignedProfileHtml(escapeHtml)
        : '<div class="wd-inline-error">' + escapeHtml(
            err?.timeout ? err.message : loadFailureMessage(
              err,
              'Không tải được bài viết. Vui lòng thử lại.',
            )) + '</div>';
    }
    return statusCode(err) === 403;
  }
}

// Horizontal-only reveal: scrollIntoView would also scroll the page vertically.
function revealActiveTab(tabs: HTMLElement, selector = '.tab-btn.active:not([hidden])') {
  const active = tabs.querySelector<HTMLElement>(selector);
  if (!active) return;
  const item = active.getBoundingClientRect();
  const strip = tabs.getBoundingClientRect();
  if (item.left < strip.left) tabs.scrollLeft -= strip.left - item.left;
  else if (item.right > strip.right) tabs.scrollLeft += item.right - strip.right;
}

function revealPromptBankChips() {
  const taskStrip = $('pb-filter-tabs');
  if (taskStrip && !taskStrip.classList.contains('hidden')) {
    revealActiveTab(taskStrip, '.essay-filter-btn.is-active:not([hidden])');
  }
  const topicRow = $('pb-topic-filters');
  if (topicRow && !topicRow.classList.contains('hidden')) {
    revealActiveTab(topicRow, '.essay-filter-btn.is-active:not([hidden])');
  }
  const diffRow = $('pb-difficulty-filters');
  if (diffRow && !diffRow.classList.contains('hidden')) {
    revealActiveTab(diffRow, '.essay-filter-btn.is-active:not([hidden])');
  }
}

function setTabActive(tab: string, ps: PageState, api: any) {
  const assignBtn = $('tab-assignments');
  const essayBtn = $('tab-essays');
  const tipsBtn = $('tab-tips');
  const pbBtn = $('tab-prompt-bank');

  if (assignBtn) assignBtn.classList.toggle('active', tab === 'assignments');
  if (essayBtn) essayBtn.classList.toggle('active', tab === 'essays');
  if (tipsBtn) tipsBtn.classList.toggle('active', tab === 'tips');
  if (pbBtn) pbBtn.classList.toggle('active', tab === 'prompt-bank');
  // Every content reconcile (dialog open/close, history) selects the tab, so
  // reveal it inside the strip only and never move the learner's page.
  const tabs = document.querySelector<HTMLElement>('.wd-tabs');
  if (tabs) revealActiveTab(tabs);

  const contAssignments = $('content-assignments');
  const contEssays = $('content-essays');
  const contTips = $('content-tips');
  const contPB = $('content-prompt-bank');

  if (contAssignments) contAssignments.classList.toggle('hidden', tab !== 'assignments');
  if (contEssays) contEssays.classList.toggle('hidden', tab !== 'essays');
  if (contTips) contTips.classList.toggle('hidden', tab !== 'tips');
  if (contPB) contPB.classList.toggle('hidden', tab !== 'prompt-bank');
  if (tab === 'prompt-bank') revealPromptBankChips();

  // The bounded content controller owns canonical reads on tab/history changes.
}

const DEFAULT_WRITING_PREVIEW_TITLE = 'Chế độ xem trước';
const DEFAULT_WRITING_PREVIEW_BODY =
  'Quyền Writing chưa được kích hoạt cho tài khoản này. Bạn vẫn có thể xem '
  + 'các bài đã nộp trước đây — liên hệ giáo viên để được kích hoạt tính năng nộp bài mới.';

function renderWritingPreviewBanner(banner: HTMLElement | null, perms: any) {
  if (!banner) return;
  const hidden = perms.writing === true || perms.permissions_unavailable === true;
  banner.classList.toggle('hidden', hidden);
  if (hidden) return;
  const titleEl = banner.querySelector<HTMLElement>('.wd-preview-banner__title');
  const bodyEl = banner.querySelector<HTMLElement>('.wd-preview-banner__body');
  const actionsEl = banner.querySelector<HTMLElement>('.wd-preview-banner__actions');
  const expiredDate = expiredScopeDateVi(perms, ['writing']);
  if (!expiredDate) {
    if (titleEl) titleEl.textContent = DEFAULT_WRITING_PREVIEW_TITLE;
    if (bodyEl) bodyEl.textContent = DEFAULT_WRITING_PREVIEW_BODY;
    if (actionsEl) {
      actionsEl.innerHTML = '';
      actionsEl.classList.add('hidden');
    }
    return;
  }
  const copy = expiredCodeLockCopy(expiredDate);
  if (titleEl) titleEl.textContent = copy.title;
  if (bodyEl) bodyEl.textContent = copy.body;
  if (actionsEl) {
    actionsEl.innerHTML = '';
    if (routeFor('/activate')?.status === 'live') {
      const primary = document.createElement('a');
      primary.href = '/activate';
      primary.className = 'btn-primary';
      primary.textContent = copy.primaryLabel;
      actionsEl.appendChild(primary);
    }
    const secondary = document.createElement('a');
    secondary.href = '/account';
    secondary.className = 'btn-secondary';
    secondary.textContent = copy.secondaryLabel;
    actionsEl.appendChild(secondary);
    actionsEl.classList.remove('hidden');
  }
}

async function prepareWritingPreview(permissions: Promise<any>, isCurrent: () => boolean) {
  try {
    const perms = await permissions;
    if (perms && isCurrent()) {
      renderWritingPreviewBanner($('writing-preview-banner'), perms);
    }
  } catch {
    // Preserve the existing permission-failure behavior; the post-render gate
    // reports the error. A failed/bounded read must not leave content invisible.
  } finally {
    if (isCurrent()) $('content')?.classList.remove('wd-permissions-pending');
  }
}

async function applyWritingPermissionGating(apiOrPromise: any, isCurrent: () => boolean): Promise<boolean> {
  try {
    const perms = await (apiOrPromise && typeof apiOrPromise.then === 'function'
      ? apiOrPromise
      : apiOrPromise.get('/api/student/permissions'));
    if (!perms || !isCurrent()) return false;
    const permsUnavailable = perms.permissions_unavailable === true;
    const permitted = perms.writing === true;
    const assignmentButtons = document.querySelectorAll<HTMLButtonElement>('.btn-start-assignment');
    const modalSubmit = $('modal-btn-submit') as HTMLButtonElement | null;

    if (permitted) {
      assignmentButtons.forEach((btn) => {
        btn.disabled = false;
        btn.classList.remove('opacity-50', 'cursor-not-allowed');
        btn.title = '';
      });
      if (modalSubmit) {
        modalSubmit.disabled = false;
        modalSubmit.classList.remove('opacity-50', 'cursor-not-allowed');
        modalSubmit.title = '';
      }
    } else if (permsUnavailable) {
      const msg = 'Chưa đọc được quyền của bạn. Tải lại trang để thử lại.';
      assignmentButtons.forEach((btn) => {
        btn.disabled = true;
        btn.classList.add('opacity-50', 'cursor-not-allowed');
        btn.title = msg;
        btn.textContent = msg;
      });
      if (modalSubmit) {
        modalSubmit.disabled = true;
        modalSubmit.classList.add('opacity-50', 'cursor-not-allowed');
        modalSubmit.title = msg;
      }
    } else {
      assignmentButtons.forEach((btn) => {
        btn.disabled = true;
        btn.classList.add('opacity-50', 'cursor-not-allowed');
        btn.title = 'Quyền Writing chưa được kích hoạt';
        btn.textContent = '🔒 Chưa kích hoạt';
      });
      if (modalSubmit) {
        modalSubmit.disabled = true;
        modalSubmit.classList.add('opacity-50', 'cursor-not-allowed');
        modalSubmit.title = 'Quyền Writing chưa được kích hoạt';
      }
    }
    return permitted;
  } catch (err) {
    console.warn('[writing] permission fetch failed:', err);
    return false;
  }
}

// Khớp bản legacy (dòng 605 của writing-dashboard.html) và khớp /speaking.
const LOGIN_URL = '/login';

export function WritingBehavior() {
  const { status, user } = useAuth();
  const modalStateRef = useRef<ModalState | null>(null);
  if (!modalStateRef.current) {
    modalStateRef.current = createModalState(createPageState());
  }
  const lifecycle = modalStateRef.current;
  // Bumped by "Thử lại" after a data-stage failure: re-runs the main effect
  // (fresh generation, listeners re-wired, lists back to "Đang tải…").
  const [retryNonce, setRetryNonce] = useState(0);
  const dismissedAccountRef = useRef<string | null>(null);
  const statusRef = useRef(status);
  const errorStageRef = useRef<string | null>(null);
  const bootstrapViewRef = useRef<WritingBootstrapView | null>(null);
  if (!bootstrapViewRef.current) {
    bootstrapViewRef.current = {
      error: (e) => {
        errorStageRef.current = e.stage;
        showWritingBootstrapError(document, e);
      },
      signedOut: () => window.location.replace(LOGIN_URL),
      ready: () => { errorStageRef.current = null; },
    };
  }
  const bootstrapView = bootstrapViewRef.current;

  useEffect(() => { statusRef.current = status; }, [status]);

  // "Thử lại". A data-stage failure re-runs the bootstrap in place. A
  // session/globals failure reloads: an in-page re-run would wait on the very
  // Supabase lock / script that is stuck in this document.
  useEffect(() => {
    const btn = $('error-retry');
    if (!btn) return;
    const onRetry = () => {
      if (errorStageRef.current === 'data' && statusRef.current === 'signed-in') {
        errorStageRef.current = null;
        clearWritingBootstrapError(document);
        setRetryNonce((n) => n + 1);
      } else {
        window.location.reload();
      }
    };
    btn.addEventListener('click', onRetry);
    return () => btn.removeEventListener('click', onRetry);
  }, []);

  // Auth watchdog. AuthProvider awaits `sb.auth.getSession()` with no deadline;
  // when that hangs (auth lock held, token refresh stalled) `status` stays
  // `initial-loading`, the main effect below never starts, and the page sat on
  // its placeholders with no error (staging, >100 s). Any status change tears
  // this down, so the pending session promise only ever settles by deadline.
  useEffect(() => {
    if (status !== 'initial-loading') return;
    let alive = true;
    void runWritingBootstrap({
      getSession: () => new Promise(() => {}),
      load: () => true,
      view: bootstrapView,
      isCurrent: () => alive,
    });
    return () => { alive = false; };
  }, [status, bootstrapView]);

  useLayoutEffect(() => () => {
    // Remove read-only content and invalidate active loads before paint on account/logout switch.
    lifecycle.page.generation += 1;
    lifecycle.page.dead = true;
    lifecycle.page.contentNavigation?.dispose();
    lifecycle.page.contentNavigation = null;
    hideDeliveredNotice();
    document.getElementById(RETAINED_DRAFTS_ID)?.remove();
    $('pb-removed-drafts')?.replaceChildren();
  }, [status, user?.id, lifecycle]);

  // Cổng fail-closed (ADR-011) — dùng replace() để nút Back không dựng lại trang
  // riêng tư từ lịch sử. Bản legacy tương ứng: kiểm `getSession()` rồi đá về
  // trang đăng nhập.
  useEffect(() => {
    if (status === 'signed-out') {
      try { clearWritingAdmissionIntents(window.sessionStorage); } catch { /* sign-out still proceeds */ }
      window.location.replace(LOGIN_URL);
    }
  }, [status]);

  useEffect(() => {
    // CHỜ ĐĂNG NHẬP XONG rồi mới gọi API. Chỉ chờ `window.api` là KHÔNG ĐỦ:
    // `api.js` tạo `window.api` sớm hơn lúc `initSupabase()` của AuthedShell
    // điền xong client dùng chung, nên có một khoảng mà request đi ra KHÔNG kèm
    // bearer. `api.js` coi 401 là đã đăng xuất và đá về trang đăng nhập — tức
    // học viên hợp lệ bị văng khỏi trang. (Codex bắt ở #950 vòng 2.)
    if (status !== 'signed-in' || !user?.id) return;
    try { clearWritingAdmissionIntents(window.sessionStorage, user.id); } catch { /* server still verifies ownership */ }

    const ps = lifecycle.page;
    const generation = ps.generation + 1;
    ps.generation = generation;
    ps.dead = false;
    ps.allEssays = [];
    ps.untimedAssignmentIds = new Set();
    ps.allTips = [];
    ps.tipsLoaded = false;
    ps.allPrompts = [];
    ps.promptBankEnabled = false;
    ps.pbRendered = false;
    ps.tipFilter = 'all'; ps.tipTypeFilter = 'all'; ps.pbFilter = 'all'; ps.pbTopicFilter = 'all'; ps.pbDifficultyFilter = 'all'; ps.currentFilter = 'all';
    const openedWith = new URLSearchParams(window.location.search);
    ps.pbFilterFromUrl = openedWith.get('tab') === 'prompt-bank' ? openedWith.get('task') : null;
    document.querySelectorAll('.essay-filter-btn[data-filter]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-filter') === 'all');
    });
    document.querySelectorAll<HTMLElement>('[data-pb-filter]').forEach((btn) => {
      const active = btn.getAttribute('data-pb-filter') === 'all';
      btn.hidden = false;
      btn.classList.remove('hidden');
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    ['pb-topic-filters', 'pb-difficulty-filters'].forEach((id) => {
      const row = $(id);
      if (row) {
        row.classList.add('hidden');
        row.replaceChildren();
      }
    });
    ps.contentNavigation?.dispose(); ps.contentNavigation = null;
    ['tips-list', 'pb-removed-drafts', 'pb-list', 'tip-modal-body'].forEach(id => $(id)?.replaceChildren());
    hide('tip-modal');

    // Account switch must hide the previous learner synchronously, before the
    // new canonical reads resolve. Empty counts/lists are preferable to a
    // momentary cross-account disclosure.
    $('content')?.classList.add('wd-permissions-pending');
    hide('writing-preview-banner');
    ['assignments-count', 'essays-count', 'essays-new-badge'].forEach((id) => {
      const el = $(id);
      if (el) el.textContent = '';
    });
    $('essays-new-badge')?.classList.add('hidden');
    hideDeliveredNotice();
    document.getElementById(RETAINED_DRAFTS_ID)?.remove();
    const assignmentsList = $('assignments-list');
    const essaysList = $('essays-list');
    if (assignmentsList) {
      assignmentsList.setAttribute('aria-busy', 'true');
      assignmentsList.innerHTML = '';
    }
    show('assignments-loading');
    const deadlinesSurface = $('deadlines-surface');
    if (deadlinesSurface) {
      deadlinesSurface.classList.remove('hidden');
      deadlinesSurface.classList.add('is-loading');
      deadlinesSurface.setAttribute('aria-busy', 'true');
    }
    const deadlinesList = $('deadlines-list');
    if (deadlinesList) deadlinesList.innerHTML = '<div class="wd-deadline-row" aria-hidden="true"><span class="wd-skeleton-line">&nbsp;</span></div>'.repeat(2);
    if (essaysList) essaysList.innerHTML = '<p class="text-sm py-8 text-center" style="color:var(--av-text-muted)">Đang tải…</p>';
    hide('assignments-empty');
    hide('essays-empty');
    syncPromptBankEntrypoints(false);

    // Every listener and async callback in this mount shares the same
    // component-owned lifecycle object.
    const ms = lifecycle;
    if (dismissedAccountRef.current !== user.id) {
      ps.dismissedDeliveredIds.clear();
      dismissedAccountRef.current = user.id;
    }
    ms.dead = false;
    ms.accountId = user.id;
    clearForeignLocalDrafts(draftStorage(), user.id);
    writingDraftQueue.keepOnly(user.id);
    clearForeignTask2Outlines(outlineStorage(), user.id);

    const cleanups: Array<() => void> = [];
    const on = (el: Element | Document | null, ev: string, fn: any) => {
      if (!el) return;
      el.addEventListener(ev, fn);
      cleanups.push(() => el.removeEventListener(ev, fn));
    };
    on(document, 'av-chrome-signed-out', () => {
      clearForeignLocalDrafts(draftStorage(), null);
      writingDraftQueue.keepOnly(null);
      clearForeignTask2Outlines(outlineStorage(), null);
    });
    // R119 (ENROLL-0060 FR-052): when the server says another device took
    // the session, AuthProvider runs this before the local sign-out. It keeps
    // the open editor's text in this tab; `false` (nothing open or blank)
    // keeps /login from claiming a draft was saved.
    cleanups.push(registerDraftSaver(() => keepModalLocalDraft(ms)));
    // Back/Forward can swap this page for a new screen (item 557). Capture runs
    // before the listener that swaps it, so the editor's text is still there.
    const onPopState = () => flushPendingAutoSave(ms, false);
    const onPageHide = () => flushPendingAutoSave(ms, true);
    window.addEventListener('popstate', onPopState, true);
    window.addEventListener('pagehide', onPageHide);
    cleanups.push(() => {
      window.removeEventListener('popstate', onPopState, true);
      window.removeEventListener('pagehide', onPageHide);
    });

    const isCurrent = () => !ps.dead && ps.generation === generation && ms.accountId === user.id;
    // A page left open past 00:00: read the turns again when they come back, or
    // on return to a tab whose timer slept through it (item 961).
    const onQuotaReset = () => {
      void refreshQuotaAfterReset(ms, spHooks()).then((read) => { if (read && isCurrent()) afterEligibility(ps, ms); });
    };
    const onVisible = () => { if (document.visibilityState === 'visible') onQuotaReset(); };
    ps.onQuotaReset = onQuotaReset;
    document.addEventListener('visibilitychange', onVisible);
    cleanups.push(() => {
      document.removeEventListener('visibilitychange', onVisible);
      if (ps.quotaResetTimer) clearTimeout(ps.quotaResetTimer);
      ps.quotaResetTimer = null;
      if (ps.onQuotaReset === onQuotaReset) ps.onQuotaReset = null;
    });
    // Wired once `prepare` has the globals; `load` and the tail below reuse them.
    let api: any = null;
    let contentNavigation: ReturnType<typeof createWritingContentDialog> | null = null;
    let permissionsPromise: Promise<any> | null = null;

    // Phase wiring that must run SYNCHRONOUSLY once the globals exist — the
    // "listener before await" contract above.
    const wire = () => {
      // GẮN LISTENER TRƯỚC ANY AWAIT
      const tabAssignments = $('tab-assignments');
      const tabEssays = $('tab-essays');
      const tabTips = $('tab-tips');
      const tabPromptBank = $('tab-prompt-bank');
      const tabs = document.querySelector<HTMLElement>('.wd-tabs');
      if (tabs) {
        const updateOverflow = () => {
          const start = tabs.scrollLeft > 1;
          const end = tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 1;
          const overflow = start ? (end ? 'both' : 'start') : (end ? 'end' : 'none');
          tabs.dataset.overflow = overflow;
          if (tabs.parentElement) tabs.parentElement.dataset.overflow = overflow;
        };
        const resize = new ResizeObserver(() => {
          // Late tab/count reads may resize the strip while the learner is
          // reading below it. Adjust this scroller without moving the page.
          revealActiveTab(tabs);
          if (!$('content-prompt-bank')?.classList.contains('hidden')) revealPromptBankChips();
          updateOverflow();
        });
        resize.observe(tabs);
        tabs.querySelectorAll('.tab-btn').forEach(tab => resize.observe(tab));
        cleanups.push(() => resize.disconnect());
        on(tabs, 'scroll', updateOverflow);
        updateOverflow();
      }
      const tipModalClose = $('tip-modal-close');
      const tipModalBackdrop = $('tip-modal-backdrop');
      const spellBtnBack = $('spell-btn-back');
      const spellBtnSubmit = $('spell-btn-submit');
      const textarea = $('modal-essay-textarea') as HTMLTextAreaElement | null;
      const saveBtn = $('modal-btn-save') as HTMLButtonElement | null;
      const submitBtn = $('modal-btn-submit') as HTMLButtonElement | null;
      const modalClose = $('modal-close') as HTMLButtonElement | null;

      const nav = createWritingContentDialog({
        account: user.id, current: isCurrent,
        read: kind => kind === 'tip' ? loadTips(api, ps) : loadPromptBank(api, ps, ms),
        render: (kind, item) => {
          if (kind === 'tip') { renderTipModal(item); return; }
          renderPromptModal(item);
          attachPromptModalSelfPracticeAction(item, ms);
        },
        prepare: kind => kind === 'tip' ? waitForTipRenderer(getTipRenderer) : Promise.resolve(),
        selectTab: tab => {
          setTabActive(tab, ps, api);
          if (tab === 'prompt-bank' && !ps.selfPractice && !ps.selfPracticeLoading) {
            void fetchSelfPracticeEligibility($, ps).then((elig) => {
              if (!ps.dead && elig) afterEligibility(ps, ms);
            });
          }
        },
        filters: () => ({
          tipFilter: ps.tipFilter,
          tipTypeFilter: ps.tipTypeFilter,
          pbFilter: ps.pbFilter,
          pbTopicFilter: ps.pbTopicFilter,
          pbDifficultyFilter: ps.pbDifficultyFilter,
        }),
        restoreFilters: filters => {
          ps.pbFilterFromUrl = null; // coming back from a prompt wins over the link
          Object.assign(ps, {
            tipFilter: filters.tipFilter,
            tipTypeFilter: filters.tipTypeFilter,
            pbFilter: filters.pbFilter,
            pbTopicFilter: filters.pbTopicFilter || 'all',
            pbDifficultyFilter: filters.pbDifficultyFilter || 'all',
          });
          for (const [attribute, value] of [['data-tip-filter', ps.tipFilter], ['data-tip-type-filter', ps.tipTypeFilter], ['data-pb-filter', ps.pbFilter]]) {
            document.querySelectorAll(`[${attribute}]`).forEach((btn) => {
              const active = btn.getAttribute(attribute) === value;
              btn.classList.toggle('is-active', active);
              if (attribute === 'data-pb-filter') btn.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
          }
          if (ps.pbRendered) renderPromptBank(ps, ms);
        },
      });
      contentNavigation = nav;
      ps.contentNavigation = nav;
      on(tabAssignments, 'click', () => nav.tab('assignments'));
      on(tabEssays, 'click', () => nav.tab('essays'));
      on(tabTips, 'click', () => nav.tab('tips'));
      on(tabPromptBank, 'click', () => nav.tab('prompt-bank'));
      on($('assignments-empty-prompt-bank'), 'click', () => {
        if (isPromptBankAvailable()) nav.tab('prompt-bank');
      });
      on($('tips-retry'), 'click', () => { void loadTips(api, ps).catch(() => {}); });

      wireEssayFilterTabs(ps, on);
      wirePromptFilterTabs(ps, ms, on);
      wireTipFilterTabs(ps, on);

      on(tipModalClose, 'click', nav.close);
      on(tipModalBackdrop, 'click', nav.close);
      on(document, 'keydown', (ev: KeyboardEvent) => {
        if (nav.keydown(ev)) return;
        trapSubmitModalFocus(ev, ms);
        if (ev.key === 'Escape' && !$('spell-panel')?.classList.contains('hidden')) {
          hideSpellPanel();
          textarea?.focus();
          return;
        }
        if (ev.key === 'Escape' && !ms.room && !$('submit-modal')?.classList.contains('hidden')) {
          closeByLearner(ms);
        }
      });

      // Modal wiring — dùng ms (modal state) duy nhất
      on(modalClose, 'click', () => closeByLearner(ms));

      if (textarea) {
        on(textarea, 'input', () => {
          if (ms.draftRecovery) return;
          updateModalWordCount();
          keepModalLocalDraft(ms);
          scheduleModalAutoSave(ms);
        });
        setupAntiPaste(textarea, ms, on);
      }

      const outlineEls = outlineElements();
      if (outlineEls.panel) {
        on(outlineEls.panel, 'toggle', () => {
          if (!ms.workspaceReady || ms.dead || !ms.selfPractice) return;
          const sp = ms.selfPractice;
          const isOpen = outlineEls.panel!.open;
          if (isOpen === sp.lastManagedOpen) return;
          sp.lastManagedOpen = isOpen;
          if (isOpen && isActiveSelfPracticeTask2(ms, sp)) {
            trackOutlineOpen(sp);
          }
        });
      }
      for (const fieldEl of [outlineEls.thesis, outlineEls.body1, outlineEls.body2]) {
        if (!fieldEl) continue;
        on(fieldEl, 'input', () => {
          if (!ms.workspaceReady || ms.dead || !ms.selfPractice || !ms.accountId) return;
          if (!isActiveSelfPracticeTask2(ms)) return;
          writeTask2Outline(outlineStorage(), ms.accountId, ms.selfPractice.sessionId, readOutlineDomValues(ms));
        });
        on(fieldEl, 'focus', () => {
          if (!ms.workspaceReady || ms.dead || !ms.selfPractice) return;
          if (!isActiveSelfPracticeTask2(ms)) return;
          trackOutlineOpen(ms.selfPractice);
        });
        for (const evName of ['copy', 'cut'] as const) {
          on(fieldEl, evName, () => {
            if (!ms.selfPractice || ms.dead) return;
            // Copying with nothing selected leaves the clipboard as it was.
            if (ms.selfPractice.lastOutlineCopy && !selectedText(fieldEl)) return;
            const copied = extractCopiedOutlineText(fieldEl, document);
            if (!copied) return;
            ms.selfPractice.lastOutlineCopy = {
              text: copied,
              kind: evName,
              copiedAt: Date.now(),
              hasExternalPaste: Boolean(ms.selfPractice.outlineHasExternalPaste),
            };
          });
        }
        on(fieldEl, 'paste', (ev: ClipboardEvent) => {
          if (!ms.selfPractice || ms.dead) return;
          const clip = ev.clipboardData || (window as any).clipboardData;
          const pasted = clip ? clip.getData('text') : '';
          const len = (pasted || '').length;
          if (isOwnWritingText(pasted, ms)) return;
          if (len > PASTE_BLOCK_THRESHOLD) {
            ev.preventDefault();
            showModalNotice('warning', 'Không dán được đoạn dài ' + len + ' ký tự vào dàn ý. Bạn hãy tự ghi ý chính.');
            recordSelfPracticePaste(ms.selfPractice, { char_count: len, timestamp: new Date().toISOString() });
            return;
          }
          if (len >= PASTE_LOG_THRESHOLD) {
            ms.selfPractice.outlineHasExternalPaste = true;
            if (ms.accountId && isActiveSelfPracticeTask2(ms)) {
              writeTask2Outline(outlineStorage(), ms.accountId, ms.selfPractice.sessionId, readOutlineDomValues(ms));
            }
            recordSelfPracticePaste(ms.selfPractice, { char_count: len, timestamp: new Date().toISOString() });
          }
        });
      }
      if (outlineEls.samplesLink) {
        on(outlineEls.samplesLink, 'click', (ev: MouseEvent) => {
          if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
          ev.preventDefault();
          if (ms.selfPractice) {
            void saveSelfPracticeDraft(ms, spHooks());
          }
          closeModal(ms);
          try {
            if (window.history.state && WRITING_LIBRARY_MARKER in window.history.state) {
              const nextState = { ...window.history.state };
              delete nextState[WRITING_LIBRARY_MARKER];
              window.history.replaceState(nextState, '', window.location.href);
            }
          } catch { /* ignore */ }
          ps.tipFilter = 'task_2';
          ps.tipTypeFilter = 'outline';
          ps.contentNavigation?.tab('tips');
          ps.tipFilter = 'task_2';
          ps.tipTypeFilter = 'outline';
          syncTipFilterChips(ps);
          renderTips(ps);
        });
      }

      on(saveBtn, 'click', () => {
        saveDraft(ms);
      });

      on(submitBtn, 'click', () => {
        submitFromModal(ms, false);
      });

      on(spellBtnBack, 'click', () => {
        hideSpellPanel();
        if (textarea) textarea.focus();
      });

      on(spellBtnSubmit, 'click', () => {
        hideSpellPanel();
        // Skips the spelling step only: the learner still gets the submit question.
        submitFromModal(ms, false, async () => []);
      });
    };

    (async () => {
      clearWritingBootstrapError(document);
      // ONE deadline over globals → listeners → the two canonical lists. Every
      // failure/timeout ends in the #error box with "Thử lại" (see the module).
      await runWritingBootstrap({
        // This effect only runs once AuthProvider confirmed the session; the
        // pre-auth wait is bounded by the watchdog effect above.
        getSession: () => ({ userId: user.id }),
        prepare: async () => {
          // `whenGlobalReady` thay cho vòng thăm dò tự chế: nó có hạn giờ VÀ báo
          // lỗi khi hết hạn. Hết hạn trước đây là `return` im lặng — trang đứng
          // ở chữ giữ chỗ mãi mãi; giờ `false` thành hộp lỗi có "Thử lại".
          const ok = await whenGlobalReady(
            () => typeof (window as any).api?.get === 'function' &&
              typeof (window as any).WritingSubmitReceipt?.begin === 'function',
            'window.api + WritingSubmitReceipt (writing)',
          );
          if (!ok || !isCurrent()) return ok;
          api = (window as any).api;
          wire();
          const initialParams = new URLSearchParams(window.location.search);
          if (initialParams.get('tab') === 'tips') {
            const reqTipTask = initialParams.get('tip_task');
            const reqTipType = initialParams.get('tip_type');
            if (reqTipTask && ['all', 'task_1', 'task_2', 'both'].includes(reqTipTask)) ps.tipFilter = reqTipTask;
            if (reqTipType && ['all', 'tip', 'knowledge', 'sample', 'outline'].includes(reqTipType)) ps.tipTypeFilter = reqTipType;
            syncTipFilterChips(ps);
          } else if (initialParams.get('tab') === 'essays') {
            const requestedFilter = initialParams.get('filter');
            if (requestedFilter && ['all', 'delivered', 'pending', 'flagged'].includes(requestedFilter)) {
              ps.currentFilter = requestedFilter;
              document.querySelectorAll('.essay-filter-btn[data-filter]').forEach((btn) => {
                btn.classList.toggle('is-active', btn.getAttribute('data-filter') === requestedFilter);
              });
            }
            setTabActive('essays', ps, api);
          }
          return true;
        },
        load: async () => {
          // ASYNC LOADS (now that listeners are attached)
          void contentNavigation?.reconcile();
          // Resolve banner layout before the content's first paint;
          // delivered-feedback toast loads independently out of tab flow so a
          // slow `my-essays` read never keeps `.wd-permissions-pending` hidden.
          permissionsPromise = getWithTimeout(api, '/api/student/permissions');
          void prepareWritingPreview(permissionsPromise, isCurrent);
          const [assignmentsOk, essaysOk] = await Promise.all([loadAssignments(api, ms), loadEssays(api, ms)]);
          return assignmentsOk && essaysOk;
        },
        view: bootstrapView,
        isCurrent,
      });
      // A session/globals failure leaves nothing wired; a data failure keeps the
      // half that loaded usable, so the tail still reconciles and gates.
      if (!api || !isCurrent()) return;
      // Off the critical path: this read only decides whether the hidden "Kho
      // đề" tab appears, so it no longer competes with the two lists above.
      const urlParams = new URLSearchParams(window.location.search);
      const wantsPromptBank = urlParams.get('tab') === 'prompt-bank';
      const requestedSelfPracticePrompt = urlParams.get('self_practice_prompt_id');
      const eligPromise = (wantsPromptBank || requestedSelfPracticePrompt)
        ? fetchSelfPracticeEligibility($, ps).then((elig) => {
            if (isCurrent()) afterEligibility(ps, ms);
            return elig;
          })
        : Promise.resolve(null);
      if (!wantsPromptBank) void loadPromptBank(api, ps, ms).catch(() => {});
      hideSubmissionNotice();
      if (ms.accountId) await reconcilePendingSubmissions(ms.accountId, api, ms);
      if (!isCurrent()) return;
      const hasWritingPerm = await applyWritingPermissionGating(permissionsPromise, isCurrent);
      if (!isCurrent()) return;
      ps.writingPermitted = hasWritingPerm;
      const requestedAssignment = new URLSearchParams(window.location.search).get('assignment_id');
      const wantsCompose = urlParams.get('compose') === '1';
      if (requestedAssignment) {
        // Reload may recover a saved intent; URL presence alone must not mint
        // a new strict-admission nonce without an explicit learner action.
        await openSubmitModal(requestedAssignment, window as any, api, ms, false);
        if (!isCurrent()) return;
      } else if (requestedSelfPracticePrompt) {
        await eligPromise;
        if (!isCurrent()) return;
        await openSelfPracticeSession(requestedSelfPracticePrompt, api, ms, spHooks());
        if (!isCurrent()) return;
      } else if (wantsCompose) {
        if (hasWritingPerm) {
          openScratchpadComposer(ms);
        } else {
          showSubmissionNotice('warning', 'Quyền Writing chưa được kích hoạt để mở trình soạn bài.');
        }
      }
    })();

    return () => {
      ps.contentNavigation?.dispose(); ps.contentNavigation = null;
      if (ps.generation === generation) ps.dead = true;
      ms.dead = true;
      closeTimedStart(ms);
      if (ms.accountId === user.id) {
        closeModal(ms);
        ms.accountId = null;
      }
      if (ms.autoSaveTimer) clearTimeout(ms.autoSaveTimer);
      if (ms.countdownInterval) clearInterval(ms.countdownInterval);
      if (ms.elapsedInterval) clearInterval(ms.elapsedInterval);
      cleanups.forEach((fn) => fn());
    };
  }, [status, user?.id, retryNonce]);

  return null;
}

// Test seams (R119): exported here, not on the declarations, so the source
// extractors in tests/core-operation-integration.test.mjs still see plain
// function declarations.
export {
  closeModal, createModalState, createPageState, keepModalLocalDraft, reconcileSubmission, renderModal,
  loadAssignments, renderRetainedDrafts, saveDraft, submitFromModal,
};
