'use client';
import { lazyLegacyRoom } from '@/components/exam-room/lazy-legacy-room';
import { InlineBold } from '@/components/learner/inline-bold';
import { VocabularyAudioButton as AudioButton } from '@/components/vocabulary-audio-button';

import { createPortal } from 'react-dom';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import {
  applyReviewReceipt,
  DUE_BATCH_SIZE,
  dueRemainingCount,
  flashcardReturnHref,
  flashcardSourceCopy,
  nextIntervalLabel,
  normalizePersonalStack,
  normalizePublicStack,
  normalizeReviewReceipt,
  parseFlashcardStack,
} from '@/lib/flashcard-study-model.mjs';
import { learnerErrorMessage, pageErrorMessage, saveErrorMessage, SERVER_ERROR_COPY } from '@/lib/learner-error-message.mjs';
import { sendWithDeadline } from '@/lib/send-with-deadline.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { useExamRoomFlag } from '@/lib/exam-room/use-exam-room-flag';
import type { DrillSaveFailure } from './flashcard-study-room';
import { SRS_RATINGS, SRS_RATING_LABELS } from '@/lib/learning-labels.mjs';

// EXAMDRILL-0073: the room (and the "Bản in" tokens it needs) loads only when the
// 'drill' flag is on, so the page with the flag off loads exactly what it did.
const FlashcardStudyRoom = lazyLegacyRoom(() => import('./flashcard-study-room').then((module) => module.FlashcardStudyRoom));
const roomLoading = <main className="fcs-width fcs-main"><p role="status">Đang chuẩn bị bộ thẻ…</p></main>;

type Phase = 'loading' | 'active' | 'summary' | 'empty' | 'disabled' | 'error';
type Rating = 'again' | 'hard' | 'good' | 'easy';
type PublicMark = 'review' | 'known';
type PendingRating = { rating: Rating; clientId: string };

const RATINGS: Rating[] = SRS_RATINGS;
const RATING_LABEL: Record<Rating, string> = SRS_RATING_LABELS;
const SOURCE_LABEL: Record<string, string> = {
  used_well: 'Dùng tốt',
  needs_review: 'Cần ôn',
  upgrade_suggested: 'Có thể nâng cấp',
  manual: 'Tự thêm',
};

const LOAD_FAILED = 'Chưa tải được bộ thẻ. Bạn thử lại nhé.';
// Also what a cancelled save says: "Thử lưu lại" shows only beside a message.
const TRY_AGAIN = 'Bạn thử lại nhé.';

/**
 * EXAMDRILL-0073: what the room says when a stack does not load. The status decides, never the
 * server's text, which can be English ("Stack not found."). Trying again cannot bring back a
 * stack that is gone, so a 404 offers no reload.
 */
function loadFailure(caught: any): { message: string; canReload: boolean } {
  if (caught?.status === 404) return { message: 'Bộ thẻ này không tồn tại.', canReload: false };
  if (caught?.status >= 500) return { message: SERVER_ERROR_COPY, canReload: true };
  if (caught instanceof TypeError) {
    return { message: learnerErrorMessage(caught, LOAD_FAILED, { fallbackUntranslatedWithoutStatus: true }) || LOAD_FAILED, canReload: true };
  }
  return { message: LOAD_FAILED, canReload: true };
}

/** EXAMDRILL-0073 FR-006: why the server did not take a rating. A 401 is the sign-in box's job. */
function saveFailureOf(caught: any): DrillSaveFailure {
  const status = caught?.status;
  if (status === 404) return 'gone';
  if (status === 429) {
    return caught.code === 'rate_limit_exceeded' && caught.exerciseType === 'FLASHCARD' ? 'quota' : 'retry';
  }
  return status >= 400 && status < 500 && status !== 401 ? 'refused' : 'retry';
}

function newReviewId() {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  if (!window.crypto?.getRandomValues) return '';
  const bytes = window.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function parseResponse(response: Response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

/**
 * EXAMDRILL-0073 FR-013: the exam-room branch passes `noRedirect` once the stack
 * has loaded; a 401 then reports to `onUnauthorized` (the room's sign-in box)
 * and the pending rating stays on the page instead of going to /login.
 */
type PersonalAuth = { noRedirect?: () => boolean; onUnauthorized?: () => void };

async function personalRequest(
  expectedAccount: string,
  path: string,
  isCurrent: () => boolean,
  init?: RequestInit,
  auth: PersonalAuth = {},
) {
  const sb = window.getSupabase() as any;
  const initial = await sb.auth.getSession();
  let session = initial.data?.session;
  if (initial.error || !session?.access_token || session.user?.id !== expectedAccount || !isCurrent()) {
    throw new Error('Tài khoản đã thay đổi trước khi gửi yêu cầu.');
  }

  const dispatch = async (token: string) => {
    const response = await fetch(`${window.api.base}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init?.headers || {}) },
    });
    return { response, payload: await parseResponse(response), token };
  };

  let result = await dispatch(session.access_token);
  if (result.response.status === 401 && isCurrent()) {
    const refreshed = await sb.auth.getSession();
    session = refreshed.data?.session;
    if (!refreshed.error && session?.user?.id === expectedAccount
      && session.access_token && session.access_token !== result.token) {
      result = await dispatch(session.access_token);
    }
  }
  if (!result.response.ok) {
    if (result.response.status === 401 && isCurrent()) {
      const latest = await sb.auth.getSession();
      const latestSession = latest.data?.session;
      if (isCurrent() && !latest.error
        && latestSession?.user?.id === expectedAccount
        && latestSession.access_token === result.token) {
        if (auth.noRedirect?.()) auth.onUnauthorized?.();
        else {
          const next = `${window.location.pathname}${window.location.search}`;
          window.location.replace(`/login?next=${encodeURIComponent(next)}`);
        }
      }
    }
    const detail = result.payload?.detail;
    const error: any = new Error(
      typeof detail === 'string' ? detail : detail?.message || `HTTP ${result.response.status}`,
    );
    error.status = result.response.status;
    error.code = detail?.error;
    error.exerciseType = detail?.exercise_type;
    throw error;
  }
  return result.payload;
}

function readMarks(key: string): Record<string, PublicMark> {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => value === 'known' || value === 'review'),
    ) as Record<string, PublicMark>;
  } catch { return {}; }
}

function persistMark(key: string, slug: string, mark: PublicMark) {
  try {
    localStorage.setItem(key, JSON.stringify({ ...readMarks(key), [slug]: mark }));
    return true;
  } catch { return false; }
}

function Relation({ label, items }: { label: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div className="fcs-relation">
      <span>{label}</span>
      <div>{items.map((item) => <span className="fcs-chip" key={item}>{item}</span>)}</div>
    </div>
  );
}

function StateCard({ children, tone = 'neutral', role }: {
  children: React.ReactNode;
  tone?: 'neutral' | 'error';
  role?: 'alert' | 'status';
}) {
  return <div className={`fcs-state fcs-state--${tone}`} role={role}>{children}</div>;
}

export function FlashcardStudyPlayer() {
  const { status, user } = useAuth();
  // EXAMDRILL-0073 FR-013: in the exam-room branch a personal stack under way keeps
  // its account while signed out, so the pending rating stays; the same account
  // signing in again sends it, another account starts over without it.
  const heldAccountRef = useRef<string | null>(null);
  const accountKey = status === 'signed-in' && user?.id ? user.id : status === 'signed-out' ? heldAccountRef.current : null;
  // null until the runtime config has loaded; never changes after that.
  const drill = useExamRoomFlag('drill');
  const drillRef = useRef(drill);
  drillRef.current = drill;
  const [session, setSession] = useState<'active' | 'expired'>('active');
  const [revealedIndex, setRevealedIndex] = useState<number | null>(null);
  const accountRef = useRef<string | null>(accountKey);
  accountRef.current = accountKey;
  const generationRef = useRef(0);
  const mutationOwnerRef = useRef<symbol | null>(null);
  // The network came back while a rating was unsaved: one resend is owed (EXAMROOM-0066 FR-014).
  const resendOwedRef = useRef(false);
  const sourceTriggerRef = useRef<HTMLButtonElement>(null);
  const sourceDialogRef = useRef<HTMLElement>(null);
  const sourceCloseRef = useRef<HTMLButtonElement>(null);

  const [stack, setStack] = useState<any>(null);
  const [renderOwner, setRenderOwner] = useState<string | null | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>('loading');
  const [title, setTitle] = useState('Học flashcard');
  const [message, setMessage] = useState('');
  const [canReload, setCanReload] = useState(false);
  const [cards, setCards] = useState<any[]>([]);
  const [totalDue, setTotalDue] = useState<number | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const reloadingRef = useRef(false);
  const pendingReloadRef = useRef(false);
  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingRating, setPendingRating] = useState<PendingRating | null>(null);
  const [saveError, setSaveError] = useState('');
  const [saveFailure, setSaveFailure] = useState<DrillSaveFailure | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [storageOkay, setStorageOkay] = useState(true);
  const [breakdown, setBreakdown] = useState<Record<Rating, number>>({
    again: 0, hard: 0, good: 0, easy: 0,
  });
  const [publicBreakdown, setPublicBreakdown] = useState<Record<PublicMark, number>>({
    known: 0, review: 0,
  });

  const card = cards[index] || null;
  const publicMode = stack?.mode === 'wiki' || stack?.mode === 'exam';
  const isDueBatch = stack?.mode === 'personal' && stack.raw === 'auto:due';
  if (status !== 'signed-out') heldAccountRef.current = drill && stack?.mode === 'personal' && phase === 'active' ? accountKey : null;
  const held = status === 'signed-out' && Boolean(heldAccountRef.current);
  const loadIdentity = held ? `signed-in:${accountKey}` : `${status}:${accountKey || 'guest'}`;
  const revealed = revealedIndex === index;
  useEffect(() => { if (flipped) setRevealedIndex(index); }, [flipped, index]);
  useEffect(() => { if (held) setSession('expired'); }, [held]);
  const publicStorageKey = `${stack?.storageKey || ''}:account:${accountKey || 'guest'}`;

  useEffect(() => {
    const descriptor = parseFlashcardStack(new URLSearchParams(window.location.search).get('stack'));
    if (!descriptor) {
      if (drill === null) return;
      setMessage(drill
        ? 'Liên kết này bị thiếu hoặc không đúng. Bạn chọn bộ thẻ khác nhé.'
        : 'Liên kết học thiếu hoặc có stack không hợp lệ.');
      setPhase('error');
      return;
    }
    setStack((current: any) => current ?? descriptor);
  }, [drill]);

  useEffect(() => {
    if (!stack) return;
    if (status === 'initial-loading') return;
    if (stack.mode === 'personal' && !accountKey) {
      const next = `${window.location.pathname}${window.location.search}`;
      window.location.replace(`/login?next=${encodeURIComponent(next)}`);
      return;
    }

    const generation = ++generationRef.current;
    pendingReloadRef.current = false;
    setRenderOwner(accountKey);
    let disposed = false;
    const controller = new AbortController();
    const expectedAccount = accountKey;
    const ownsLoad = () => !disposed && generationRef.current === generation
      && accountRef.current === expectedAccount;

    setPhase('loading');
    setSession('active');
    setRevealedIndex(null);
    setMessage('');
    setCanReload(false);
    setCards([]);
    setTotalDue(null);
    setIndex(0);
    setFlipped(false);
    setPendingRating(null);
    setSaveError('');
    setSaveFailure(null);
    setBusy(false);
    mutationOwnerRef.current = null;
    resendOwedRef.current = false;
    setBreakdown({ again: 0, hard: 0, good: 0, easy: 0 });
    setPublicBreakdown({ known: 0, review: 0 });

    void (async () => {
      const ready = await whenGlobalReady(
        () => Boolean(window.api?.base) && (stack.mode !== 'personal' || typeof window.getSupabase === 'function'),
        'Flashcard study runtime',
      );
      if (!ready || !ownsLoad()) {
        if (ownsLoad()) {
          reloadingRef.current = false;
          setMessage('Không khởi tạo được trình học. Hãy tải lại trang.');
          setCanReload(true);
          setPhase('error');
        }
        return;
      }
      try {
        let payload;
        let normalized;
        if (stack.mode === 'personal') {
          payload = await personalRequest(
            expectedAccount!,
            `/api/flashcards/stacks/${encodeURIComponent(stack.raw)}/cards`,
            ownsLoad,
            { signal: controller.signal },
            drill && reloadTick > 0
              ? {
                noRedirect: ownsLoad,
                onUnauthorized: () => {
                  if (ownsLoad()) {
                    pendingReloadRef.current = true;
                    setSession('expired');
                  }
                },
              }
              : undefined,
          );
          normalized = normalizePersonalStack(payload, stack.raw);
        } else {
          const path = stack.mode === 'wiki'
            ? `/api/vocabulary/categories/${encodeURIComponent(stack.key)}/cards`
            : `/api/vocabulary/exam/${encodeURIComponent(stack.key)}/cards`;
          const response = await fetch(`${window.api.base}${path}`, { signal: controller.signal });
          payload = await parseResponse(response);
          if (!response.ok) {
            const error: any = new Error(response.status === 404
              ? 'Bộ thẻ này không tồn tại.' : 'Không tải được bộ thẻ.');
            error.status = response.status;
            throw error;
          }
          normalized = normalizePublicStack(payload, stack);
        }
        if (!ownsLoad()) return;
        if (!normalized) throw new Error('Máy chủ trả về bộ thẻ không đúng định dạng.');
        reloadingRef.current = false;
        setTitle(normalized.title);
        setCards(normalized.cards);
        setTotalDue('total' in normalized && typeof normalized.total === 'number' ? normalized.total : null);
        setPhase(normalized.cards.length ? 'active' : 'empty');
      } catch (caught: any) {
        if (!ownsLoad()) return;
        reloadingRef.current = false;
        if (caught?.status === 403) {
          setMessage('Flashcards chưa được bật cho tài khoản này.');
          setPhase('disabled');
        } else {
          const failure = loadFailure(caught);
          setMessage(drillRef.current ? failure.message : pageErrorMessage(caught, LOAD_FAILED) ?? LOAD_FAILED);
          setCanReload(failure.canReload);
          setPhase('error');
        }
      }
    })();

    return () => { disposed = true; controller.abort(); };
  }, [stack, loadIdentity, reloadTick]);

  // FR-013: the same account is back (here or in another tab): send the pending rating again.
  // Retries come only from a real change: the account signing back in (auth
  // state differs from the one that expired) or a focus/online event. Entering
  // "expired" never retries by itself, so a token the server keeps refusing
  // cannot loop (Codex P1 on #2597).
  const recoverRef = useRef<() => void>(() => {});
  const expiredAuthRef = useRef<string | null>(null);
  const authNow = `${status}:${user?.id || ''}`;
  useEffect(() => {
    if (!drill || session !== 'expired') { expiredAuthRef.current = null; return undefined; }
    if (expiredAuthRef.current === null) expiredAuthRef.current = authNow;
    const sameAccount = () => status === 'signed-in' && Boolean(user?.id) && user?.id === accountRef.current;
    const retry = () => { if (sameAccount()) recoverRef.current(); };
    if (authNow !== expiredAuthRef.current) { expiredAuthRef.current = authNow; retry(); }
    window.addEventListener('focus', retry);
    window.addEventListener('online', retry);
    return () => { window.removeEventListener('focus', retry); window.removeEventListener('online', retry); };
  }, [drill, session, status, user?.id, authNow]);

  useEffect(() => {
    if (!sourceOpen) return;
    sourceCloseRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setSourceOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = sourceDialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter((element) => !element.hasAttribute('hidden'));
      if (!focusable.length) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      sourceTriggerRef.current?.focus();
    };
  }, [sourceOpen]);

  const advance = useCallback(() => {
    resendOwedRef.current = false;
    setFlipped(false);
    setSaveError('');
    setSaveFailure(null);
    setPendingRating(null);
    if (index + 1 >= cards.length) setPhase('summary');
    else setIndex(index + 1);
  }, [cards.length, index]);

  const submitRating = useCallback(async (rating: Rating, retry?: PendingRating) => {
    // One rating at a time: a click, a number key and the resend can land before `busy` is drawn.
    if (mutationOwnerRef.current) return;
    if (!card || publicMode || busy || !accountKey) return;
    // FR-003: the exam-room branch rates only a card that was turned.
    if (drill && !retry && revealedIndex !== index) return;
    // An unsaved rating goes again with its own id only: a number key must not send a second one,
    // which would count the card twice if the first did reach the server.
    // With no reviews left today nothing is pending, and nothing may be sent either.
    if (drill && !retry && (pendingRating || saveFailure === 'quota')) return;
    const operation = retry || { rating, clientId: newReviewId() };
    if (!operation.clientId) {
      setSaveError('Trình duyệt không tạo được mã lưu an toàn. Hãy tải lại trang.');
      setSaveFailure('retry');
      return;
    }
    const expectedAccount = accountKey;
    const expectedGeneration = generationRef.current;
    const expectedCardId = card.id;
    const owner = Symbol('flashcard-review');
    mutationOwnerRef.current = owner;
    const ownsMutation = () => mutationOwnerRef.current === owner
      && accountRef.current === expectedAccount
      && generationRef.current === expectedGeneration;

    setPendingRating(operation);
    setBusy(true);
    setSaveError('');
    setSaveFailure(null);
    try {
      const payload = await sendWithDeadline((signal) => personalRequest(
        expectedAccount,
        `/api/flashcards/${encodeURIComponent(expectedCardId)}/review`,
        () => ownsMutation() && !signal.aborted,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Request-ID': operation.clientId,
          },
          body: JSON.stringify({
            rating: operation.rating,
            client_review_id: operation.clientId,
          }),
          signal,
        },
        drill ? { noRedirect: ownsMutation, onUnauthorized: () => { if (ownsMutation()) setSession('expired'); } } : undefined,
      ));
      const receipt = normalizeReviewReceipt(payload, expectedCardId);
      if (!receipt) throw new Error('Máy chủ chưa xác nhận bản ghi SRS hợp lệ.');
      if (!ownsMutation()) return;
      setSession('active');
      setCards((current) => current.map((item) => (
        item.id === expectedCardId
          ? { ...item, review: applyReviewReceipt(item.review, operation.rating, receipt) }
          : item
      )));
      setBreakdown((current) => ({ ...current, [operation.rating]: current[operation.rating] + 1 }));
      advance();
    } catch (caught) {
      if (ownsMutation()) {
        const failure = saveFailureOf(caught);
        setSaveError(`Chưa lưu được đánh giá: ${saveErrorMessage(caught, TRY_AGAIN) ?? TRY_AGAIN}`);
        setSaveFailure(failure);
        // Any refusal but a 401 means the token was good: close the sign-in box if it was open.
        if (failure !== 'retry') setSession('active');
        // Sending again today cannot work, so this rating is not "waiting to be saved".
        if (drill && failure === 'quota') setPendingRating(null);
      }
    } finally {
      if (mutationOwnerRef.current === owner) {
        mutationOwnerRef.current = null;
        if (accountRef.current === expectedAccount && generationRef.current === expectedGeneration) {
          setBusy(false);
        }
      }
    }
  }, [accountKey, advance, busy, card, drill, index, pendingRating, publicMode, revealedIndex, saveFailure]);

  /** FR-006: drops the card the server refuses. A deleted word is no longer due; another refusal leaves it due. */
  const skipCard = () => {
    if (busy || (saveFailure !== 'gone' && saveFailure !== 'refused')) return;
    const rest = cards.filter((_, position) => position !== index);
    setCards(rest);
    if (saveFailure === 'gone') setTotalDue((current) => (current === null ? null : Math.max(0, current - 1)));
    setFlipped(false);
    setRevealedIndex(null);
    setPendingRating(null);
    setSaveError('');
    setSaveFailure(null);
    if (!rest.length) setPhase('empty');
    else if (index >= rest.length) setPhase('summary');
  };
  // Stays "expired" until the server accepts the pending rating or reload
  // (submitRating / load effect sets "active"); with nothing pending the
  // session is simply back.
  recoverRef.current = () => {
    if (busy || reloadingRef.current) return;
    if (pendingRating) void submitRating(pendingRating.rating, pendingRating);
    else if (pendingReloadRef.current) {
      pendingReloadRef.current = false;
      reloadingRef.current = true;
      setReloadTick((tick) => tick + 1);
    } else setSession('active');
  };

  // The network is back: the unsaved rating goes once by itself, the way "Thử lưu lại" sends it.
  // One still on its way is waited for first. Only a new `online` event owes another resend, so
  // a server that keeps failing is not asked in a loop. An expired session is FR-013's job.
  const settleResendRef = useRef<() => void>(() => {});
  settleResendRef.current = () => {
    if (!resendOwedRef.current || mutationOwnerRef.current) return;
    resendOwedRef.current = false;
    if (phase === 'active' && session === 'active' && !busy && pendingRating && saveFailure === 'retry') {
      void submitRating(pendingRating.rating, pendingRating);
    }
  };
  const ratingUnsavedRef = useRef(false);
  ratingUnsavedRef.current = Boolean(pendingRating);
  useEffect(() => { settleResendRef.current(); }, [busy, pendingRating, saveFailure, session, phase]);
  useEffect(() => {
    if (!drill) return undefined;
    const onOnline = () => {
      if (!ratingUnsavedRef.current && !mutationOwnerRef.current) return;
      resendOwedRef.current = true;
      settleResendRef.current();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [drill]);

  const markPublic = useCallback((mark: PublicMark) => {
    if (!card || !publicMode || phase !== 'active') return;
    if (drill && revealedIndex !== index) return;
    if (!persistMark(publicStorageKey, card.slug, mark)) setStorageOkay(false);
    setPublicBreakdown((current) => ({ ...current, [mark]: current[mark] + 1 }));
    advance();
  }, [advance, card, drill, index, phase, publicMode, publicStorageKey, revealedIndex]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (phase !== 'active' || sourceOpen || event.repeat) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches('input, textarea, select, button, a, [contenteditable="true"]')) return;
      if (event.key === ' ') {
        event.preventDefault();
        setFlipped((value) => !value);
        return;
      }
      if (publicMode && event.key === '1') { event.preventDefault(); markPublic('review'); }
      else if (publicMode && event.key === '2') { event.preventDefault(); markPublic('known'); }
      else if (!publicMode && /^[1-4]$/.test(event.key)) {
        event.preventDefault();
        void submitRating(RATINGS[Number(event.key) - 1]);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [markPublic, phase, publicMode, sourceOpen, submitRating]);

  const reloadStack = useCallback(() => {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    setReloadTick((value) => value + 1);
  }, []);

  const restart = () => {
    setRevealedIndex(null);
    setIndex(0);
    setFlipped(false);
    setPendingRating(null);
    setSaveError('');
    setSaveFailure(null);
    setBreakdown({ again: 0, hard: 0, good: 0, easy: 0 });
    setPublicBreakdown({ known: 0, review: 0 });
    setPhase(cards.length ? 'active' : 'empty');
  };

  const renderSourceModal = (targetCard: { context?: string; sourceType?: string }) => {
    const sourceCopy = flashcardSourceCopy(targetCard.sourceType);
    return (
      <div className="av-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSourceOpen(false); }}>
        <section ref={sourceDialogRef} className="av-modal" role="dialog" aria-modal="true" aria-labelledby="fcs-source-title" aria-describedby="fcs-source-note" tabIndex={-1}>
          <header className="av-modal-header">
            <div>
              <p className="fcs-eyebrow">Ngữ cảnh cá nhân</p>
              <h2 className="av-modal-title" id="fcs-source-title">{sourceCopy.title}</h2>
            </div>
          </header>
          <div className="av-modal-body">
            <blockquote className="fcs-source-quote"><InlineBold text={targetCard.context ?? ''} /></blockquote>
            <p className="fcs-source-note" id="fcs-source-note">{sourceCopy.note}</p>
          </div>
          <footer className="av-modal-footer">
            <button ref={sourceCloseRef} type="button" className="av-button av-button-primary" onClick={() => setSourceOpen(false)}>Đóng</button>
          </footer>
        </section>
      </div>
    );
  };

  if (drill === null) {
    return <main className="fcs-width fcs-main"><StateCard role="status"><span className="fcs-spinner" /><p>Đang chuẩn bị bộ thẻ…</p></StateCard></main>;
  }
  const returnHref = flashcardReturnHref(stack?.raw || '');
  if (drill) {
    const loading = phase === 'loading' || Boolean(stack && renderOwner !== accountKey);
    const sourceCard = cards[index] || null;
    return (
      <Suspense fallback={roomLoading}>
      <FlashcardStudyRoom
        phase={loading ? 'loading' : phase}
        title={title}
        message={message}
        cards={cards}
        index={index}
        flipped={flipped}
        revealed={revealed}
        publicMode={publicMode}
        busy={busy}
        saveFailure={saveFailure}
        hasPending={Boolean(pendingRating)}
        storageOkay={storageOkay}
        previousMark={publicMode && sourceCard ? readMarks(publicStorageKey)[sourceCard.slug] || null : null}
        breakdown={breakdown}
        publicBreakdown={publicBreakdown}
        returnHref={returnHref}
        ownerKey={accountKey || 'guest'}
        attemptKey={`flashcard:${stack?.raw || ''}`}
        session={publicMode ? 'active' : session}
        onFlip={() => setFlipped((value) => !value)}
        onRate={(rating) => { void submitRating(rating); }}
        onMark={markPublic}
        onRetrySave={() => { if (pendingRating) void submitRating(pendingRating.rating, pendingRating); }}
        onSkipCard={skipCard}
        onRestart={restart}
        totalDue={isDueBatch ? totalDue : null}
        onLoadNextBatch={isDueBatch ? reloadStack : undefined}
        onReload={canReload ? reloadStack : undefined}
        onOpenSource={(trigger) => { sourceTriggerRef.current = trigger; setSourceOpen(true); }}
        flush={async () => ({ unsaved: pendingRating ? 1 : 0 })}
        // The old av-modal draws in the page's own styles: portalled out of
        // LegacyRoomRoot so base.css does not restyle it (serif title).
        sourceDialog={sourceOpen && sourceCard ? createPortal(renderSourceModal(sourceCard), document.body) : null}
      />
      </Suspense>
    );
  }
  if (phase === 'loading' || (stack && renderOwner !== accountKey)) {
    return <main className="fcs-width fcs-main"><StateCard role="status"><span className="fcs-spinner" /><p>Đang chuẩn bị bộ thẻ…</p></StateCard></main>;
  }
  if (phase === 'error' || phase === 'disabled') {
    return (
      <main className="fcs-width fcs-main">
        <StateCard tone="error" role="alert"><span className="fcs-state__icon">!</span><h2>Chưa thể mở phiên học</h2><p>{message}</p><a href={publicMode ? '/vocabulary/hub' : '/vocabulary/flashcards'}>Quay lại</a></StateCard>
      </main>
    );
  }
  if (phase === 'empty') {
    return <main className="fcs-width fcs-main"><StateCard><span className="fcs-state__icon">0</span><h2>Chưa có thẻ để học</h2><p>Bộ thẻ này đang trống hoặc chưa có thẻ đến hạn.</p><a href={returnHref}>Chọn bộ khác</a></StateCard></main>;
  }
  if (phase === 'summary') {
    if (isDueBatch && totalDue !== null) {
      const remaining = dueRemainingCount(totalDue, cards.length, breakdown.again);
      const nextLabel = remaining >= DUE_BATCH_SIZE ? 'Ôn 20 thẻ tiếp' : `Ôn ${remaining} thẻ còn lại`;
      return (
        <main className="fcs-width fcs-main">
          <section className="fcs-summary">
            <span className="fcs-summary__check">✓</span>
            <p className="fcs-eyebrow">Hoàn thành phiên ôn</p>
            <h2>{remaining > 0
              ? `Xong ${cards.length} thẻ. Còn ${remaining} thẻ đến hạn hôm nay.`
              : `Xong ${cards.length} thẻ. Hôm nay không còn thẻ đến hạn.`}</h2>
            <p>Mọi đánh giá trong tổng kết đã được máy chủ xác nhận.</p>
            <div className="fcs-breakdown">
              {RATINGS.map((rating) => <div key={rating}><strong>{breakdown[rating]}</strong><span>{RATING_LABEL[rating]}</span></div>)}
            </div>
            <div className="fcs-summary__actions">
              {remaining > 0 ? (
                <>
                  <button type="button" className="av-button av-button-primary" onClick={reloadStack}>{nextLabel}</button>
                  <a className="av-button av-button-secondary" href={returnHref}>Để mai</a>
                </>
              ) : (
                <a className="av-button av-button-primary" href={returnHref}>Chọn bộ khác</a>
              )}
            </div>
          </section>
        </main>
      );
    }
    return (
      <main className="fcs-width fcs-main">
        <section className="fcs-summary">
          <span className="fcs-summary__check">✓</span>
          <p className="fcs-eyebrow">Hoàn thành phiên ôn</p>
          <h2>Đã hoàn thành {cards.length} thẻ</h2>
          <p>{publicMode
            ? (storageOkay ? 'Đánh dấu đã được lưu trên thiết bị này.' : 'Trình duyệt không cho phép lưu; kết quả chỉ còn trong phiên này.')
            : 'Mọi đánh giá trong tổng kết đã được máy chủ xác nhận.'}</p>
          {publicMode ? (
            <div className="fcs-breakdown fcs-breakdown--two">
              <div><strong>{publicBreakdown.review}</strong><span>Cần ôn</span></div>
              <div><strong>{publicBreakdown.known}</strong><span>Tự đánh giá nhớ</span></div>
            </div>
          ) : (
            <div className="fcs-breakdown">
              {RATINGS.map((rating) => <div key={rating}><strong>{breakdown[rating]}</strong><span>{RATING_LABEL[rating]}</span></div>)}
            </div>
          )}
          <div className="fcs-summary__actions">
            <button type="button" className="av-button av-button-primary" onClick={restart}>Học lại</button>
            <a className="av-button av-button-secondary" href={returnHref}>Chọn bộ khác</a>
          </div>
        </section>
      </main>
    );
  }

  const previousMark = publicMode ? readMarks(publicStorageKey)[card.slug] : null;
  const percent = cards.length ? Math.round((index / cards.length) * 100) : 0;
  const personalContent = !publicMode && !!(card.definitionVi || card.definitionEn || card.example);

  return (
    <main className="fcs-width fcs-main">
      <div className="fcs-progress">
        <div><span>{title}</span><strong>{index + 1} / {cards.length}</strong></div>
        {isDueBatch && totalDue !== null && totalDue > DUE_BATCH_SIZE && (
          <p className="fcs-meta">Mẻ {DUE_BATCH_SIZE} thẻ trong tổng số {totalDue} thẻ đến hạn</p>
        )}
        <div className="fcs-progress__track" role="progressbar" aria-valuemin={0} aria-valuemax={cards.length} aria-valuenow={index}>
          <span style={{ width: `${percent}%` }} />
        </div>
      </div>

      <section className="fcs-stage" aria-live="polite">
        <div
          className={`fcs-card${flipped ? ' is-flipped' : ''}`}
          onClick={() => setFlipped((value) => !value)}
        >
          <article className="fcs-face fcs-face--front" aria-hidden={flipped} inert={flipped}>
            <div className="fcs-card__topline">
              <span className="fcs-pill">{publicMode ? title : (card.topic || 'My vocabulary')}</span>
              {previousMark && <span className={`fcs-memory fcs-memory--${previousMark}`}>{previousMark === 'known' ? 'Tự đánh giá nhớ' : 'Cần ôn'}</span>}
            </div>
            <div className="fcs-word">
              <p>{card.headword}</p>
              {(card.pronunciation || card.ipa) && <span>{card.pronunciation || card.ipa}</span>}
              <AudioButton url={card.audioHeadword} say={card.headword} label={`Nghe phát âm ${card.headword}`} />
            </div>
            <p className="fcs-flip-hint"><span aria-hidden="true">↻</span> Chạm hoặc nhấn Space để xem nghĩa</p>
          </article>

          <article className="fcs-face fcs-face--back" aria-hidden={!flipped} inert={!flipped}>
            <div className="fcs-back-head">
              <div><h2>{card.headword}</h2>{(card.pronunciation || card.ipa) && <span>{card.pronunciation || card.ipa}</span>}</div>
              <AudioButton url={card.audioHeadword} say={card.headword} label={`Nghe phát âm ${card.headword}`} />
            </div>
            {publicMode && (card.partOfSpeech || card.level) && <p className="fcs-meta">{[card.partOfSpeech, card.level].filter(Boolean).join(' · ')}</p>}
            {card.definitionVi && <p className="fcs-definition fcs-definition--primary">{card.definitionVi}</p>}
            {card.definitionEn && <p className="fcs-definition">{card.definitionEn}</p>}
            {card.example && (
              <div className="fcs-example">
                <div><span>Ví dụ</span>{publicMode && <AudioButton url={card.audioExample} say={card.example} label="Nghe câu ví dụ" />}</div>
                <p><InlineBold text={card.example} /></p>
              </div>
            )}
            {!publicMode && !personalContent && <div className="fcs-callout fcs-callout--notice"><span>i</span><p>Chưa có định nghĩa chi tiết. Bạn vẫn có thể xem câu gốc để nhớ ngữ cảnh.</p></div>}
            {publicMode && <Relation label="Kết hợp thường gặp" items={card.collocations} />}
            {publicMode && <Relation label="Đồng nghĩa" items={card.synonyms} />}
            {publicMode && <Relation label="Trái nghĩa" items={card.antonyms} />}
            {publicMode && card.memoryHook && <div className="fcs-callout fcs-callout--memory"><span>✦</span><p>{card.memoryHook}</p></div>}
            {publicMode && card.commonError && <div className="fcs-callout fcs-callout--warning"><span>!</span><p>{card.commonError}</p></div>}
            {!publicMode && card.context && <button ref={sourceTriggerRef} type="button" className="fcs-source" onClick={(event) => { event.stopPropagation(); setSourceOpen(true); }}>Xem câu gốc</button>}
            {!publicMode && <p className="fcs-meta">{SOURCE_LABEL[card.sourceType] || card.sourceType || 'Từ vựng cá nhân'} · {card.review ? `Đã ôn ${card.review.reviewCount} lần` : 'Chưa học'}</p>}
          </article>
        </div>
        <button type="button" className="av-button av-button-secondary" onClick={() => setFlipped(value => !value)}>{flipped ? 'Xem mặt từ' : 'Lật thẻ xem nghĩa'}</button>
      </section>

      {publicMode ? (
        <div className="fcs-actions fcs-actions--two">
          <button type="button" className="fcs-rate fcs-rate--again" onClick={() => markPublic('review')}><span>Cần ôn</span><kbd>1</kbd></button>
          <button type="button" className="fcs-rate fcs-rate--good" onClick={() => markPublic('known')}><span>Tự đánh giá nhớ</span><kbd>2</kbd></button>
        </div>
      ) : (
        <>
          <div className="fcs-actions">
            {RATINGS.map((rating, ratingIndex) => (
              <button
                type="button"
                className={`fcs-rate fcs-rate--${rating}`}
                key={rating}
                disabled={busy || !!pendingRating}
                onClick={() => void submitRating(rating)}
              >
                <span>{RATING_LABEL[rating]}</span>
                <small>{nextIntervalLabel(card, rating)}</small>
                <kbd>{ratingIndex + 1}</kbd>
              </button>
            ))}
          </div>
          {(busy || saveError) && (
            <div className={`fcs-save-state${saveError ? ' fcs-save-state--error' : ''}`} role={saveError ? 'alert' : 'status'}>
              <p>{busy ? 'Đang xác nhận tiến độ với máy chủ…' : saveError}</p>
              {!busy && saveError && pendingRating && (
                <button type="button" onClick={() => void submitRating(pendingRating.rating, pendingRating)}>Thử lưu lại</button>
              )}
            </div>
          )}
        </>
      )}
      <p className="fcs-shortcuts">Space để lật thẻ · Phím số để đánh giá</p>

      {sourceOpen && renderSourceModal(card)}
    </main>
  );
}
