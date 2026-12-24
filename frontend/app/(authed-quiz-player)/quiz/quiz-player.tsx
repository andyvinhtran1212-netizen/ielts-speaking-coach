'use client';

import { Fragment, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import type { SupabaseClient } from '@supabase/supabase-js';

import { VocabularyAudioButton } from '@/components/vocabulary-audio-button';
import { ReviewVocabSaveButton } from '@/components/review-vocab-save';
import { wordCardSavePayload } from '@/lib/review-vocab-save.mjs';
import { useReviewVocabBank } from '@/lib/use-review-vocab-bank';
import { useAuth } from '@/lib/auth/auth-provider';
import {
  correctAnswerText,
  displayItemKey,
  displayPointLabel,
  givenAnswerText,
  normalizeQuizBank,
  normalizeQuizQuery,
  quizAreaModel,
  quizCorrectedBankHref,
  quizCourseLessonId,
  quizEndPayload,
  quizCumulativeModel,
  quizResultModel,
  quizReturnTo,
  quizEngineBank,
  quizStartBody,
  quizAdmissionAllowed,
  validQuizStart,
  validQuizResume,
  validQuizProgress,
  validQuizEnd,
  validQuizReset,
  resolveQuizBank,
  safeQuizLink,
  shuffledAnswerIndices,
  stripAudioToken,
} from '@/lib/quiz-player-model.mjs';
import { QuizProgressOutbox } from '@/lib/quiz-progress-outbox.mjs';
import { quizPlayerApi } from '@/lib/quiz-player-api';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { createEngine } from '../../../public/js/quiz-engine.js';
import { buildReviewList } from '../../../public/js/quiz-review.js';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { examRoomEnabled } from '@/lib/exam-room/flags.mjs';
import { acceptsVietnameseAnswer, EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT, VIETNAMESE_ANSWER_INPUT_PROPS } from '@/lib/exam-text-input';
import { lazyLegacyRoom } from '@/components/exam-room/lazy-legacy-room';
import type { ExamRoomSaveStatus } from '@/components/exam-room/types';

// EXAMDRILL-0073: the room (and the "Bản in" tokens it needs) loads only when the
// 'drill' flag is on, so the page with the flag off loads exactly what it did.
const QuizRoom = lazyLegacyRoom(() => import('./quiz-room').then((module) => module.QuizRoom));

type Phase = 'loading' | 'error' | 'gate' | 'play' | 'finishing' | 'summary';
type CheckState = 'idle' | 'pending' | 'retry' | 'ended' | 'unknown_q' | 'review_needs_attempt';
type AnyRow = Record<string, any>;
interface RunScope { key: string; accountId: string; epoch: number; disposed: boolean; controller: AbortController; api: ReturnType<typeof quizPlayerApi>; outbox?: QuizProgressOutbox }

interface CurrentItem { question: AnyRow; item_key: string }
interface PendingCheck {
  scope: RunScope;
  sessionId: string;
  review: boolean;
  question: AnyRow;
  item_key: string;
  value: unknown;
  client_id: string;
  qid: string;
  answer_given: string;
  response_time_ms: number;
  attempt_no: number;
}
interface Feedback {
  correct: boolean;
  corrected?: string | null;
  provisional?: boolean;
  value: unknown;
  answer?: number | boolean | null;
  accept?: string[] | null;
  correctText: string;
  givenText: string;
  explain: string;
  articleUrl: string | null;
  cardKey: string | null;
}

const CHECK_TIMEOUT_MS = 15_000;
const RELOAD_SAVE_MS = 5_000;
const REFRESH_REQUIRED_COPY = 'Bài luyện tập đã cập nhật. Hãy tải lại trang để tiếp tục.';
const CHECK_RETRY_COPY = 'Chưa chấm được câu này. Kiểm tra mạng rồi bấm Thử lại.';
const CHECK_ENDED_COPY = 'Phiên này đã kết thúc ở tab khác.';
const CHECK_UNKNOWN_Q_COPY = 'Câu hỏi đã thay đổi. Tải lại bài.';
const CHECK_REVIEW_MISSING_COPY = 'Câu này chưa có lượt làm chính nên chưa chấm trong ôn tập.';

function errorCodeOf(error: unknown): string {
  const detail = (error as { detail?: unknown })?.detail;
  if (detail && typeof detail === 'object') {
    const rec = detail as Record<string, unknown>;
    if (typeof rec.code === 'string') return rec.code;
    if (typeof rec.error_code === 'string') return rec.error_code;
  }
  return '';
}

function isRefreshRequiredError(error: unknown): boolean {
  return (error as { status?: number })?.status === 409 && errorCodeOf(error) === 'quiz_client_refresh_required';
}

export function FormattedText({ value }: { value?: unknown }) {
  const parts = String(value ?? '').split(/(\*\*.+?\*\*|_{2,})/g);
  return parts.map((part, index): ReactNode => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (/^_{2,}$/.test(part)) return <u key={index} aria-label="chỗ trống">&nbsp;&nbsp;&nbsp;</u>;
    return <Fragment key={index}>{part}</Fragment>;
  });
}

export function instruction(question: AnyRow) {
  const prompt = String(question.prompt || '');
  if (question.input === 'boolean') return 'Chọn Đúng hoặc Sai.';
  if (question.input === 'choice') {
    return question.type === 'gap_mcq' || /_{2,}/.test(prompt)
      ? 'Chọn từ/cụm đúng cho chỗ trống.'
      : 'Chọn đáp án đúng.';
  }
  if (question.input === 'syllable') return 'Chọn một phương án.';
  if (question.input === 'text') {
    const rawCount = Number(question.answer_word_count);
    const count = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0;
    return count ? `Gõ đáp án vào ô trống (${count} từ).` : 'Gõ đáp án vào ô trống.';
  }
  return '';
}

export function stringList(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return '';
    const row = item as AnyRow;
    const text = row.form || row.text || row.phrase || row.word || row.headword || row.en || row.value || '';
    return text && row.pos ? `${text} (${row.pos})` : text;
  }).map(String).map((item) => item.trim()).filter(Boolean);
}

export function formatDuration(seconds: number) {
  const value = Math.max(0, Math.round(seconds));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

function QuizFrame({ active, children }: { active: string; children: ReactNode }) {
  return (
    <>
      {/* @ts-ignore custom element supplied by the shared chrome module */}
      <aver-chrome active={active} />
      {children}
    </>
  );
}

export function QuizPlayerLoading() {
  return (
    <QuizFrame active="vocabulary">
      <main className="qz-shell"><p className="qz-muted qz-loading">Đang tải bài kiểm tra…</p></main>
    </QuizFrame>
  );
}

export function QuizPlayer() {
  const { status, user } = useAuth();
  const searchParams = useSearchParams();
  const querySource = searchParams?.toString() || '';
  // EXAMDRILL-0073 FR-013: in the exam-room branch a run that is under way keeps
  // its key while signed out, so its unsent answers stay on the page; signing in
  // as the same account resumes it, another account starts over (answers dropped).
  const heldKeyRef = useRef<string | null>(null);
  const requestKey = status === 'signed-in' && user?.id ? `${user.id}:${querySource}` : status === 'signed-out' ? heldKeyRef.current : null;
  // Read once on the client: the room flag never changes during a page load.
  const [drill, setDrill] = useState<boolean | null>(null);
  useEffect(() => { setDrill(examRoomEnabled('drill')); }, []);
  const [session, setSession] = useState<'active' | 'expired'>('active');
  const sessionStateRef = useRef(session);
  sessionStateRef.current = session;
  const [questionNo, setQuestionNo] = useState(0);
  const [unsaved, setUnsaved] = useState(0);
  const [lastSavedAt, setLastSavedAt] = useState<Date | undefined>(undefined);
  const answeredRef = useRef(0);
  const ackedRef = useRef(0);
  const sentRef = useRef(0);
  const dirtySeqRef = useRef<Map<string, number>>(new Map());
  const flushingSeqRef = useRef<Array<[string, number]>>([]);
  const [ownerKey, setOwnerKey] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('');
  const [retryable, setRetryable] = useState(true);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [checkState, setCheckState] = useState<CheckState>('idle');
  const [checkError, setCheckError] = useState('');
  const [pendingValue, setPendingValue] = useState<unknown>(undefined);
  const [bank, setBank] = useState<AnyRow | null>(null);
  const [current, setCurrent] = useState<CurrentItem | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [textAnswer, setTextAnswer] = useState('');
  const [progress, setProgress] = useState({ mastered: 0, total: 0, remaining: 0 });
  const [result, setResult] = useState<AnyRow | null>(null);
  const [cumulative, setCumulative] = useState<{ correct: number; wrong: number } | null>(null);
  const [reviewRows, setReviewRows] = useState<AnyRow[]>([]);
  const [wrongOnly, setWrongOnly] = useState(true);
  const [cardKey, setCardKey] = useState<string | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [startBusy, setStartBusy] = useState(false);
  const [reopen, setReopen] = useState(0);
  const [masteryRetained, setMasteryRetained] = useState(false);
  const [saveUnconfirmed, setSaveUnconfirmed] = useState(false);
  const [canRetryEnd, setCanRetryEnd] = useState(false);
  const [retryingEnd, setRetryingEnd] = useState(false);

  const requestKeyRef = useRef<string | null>(null);
  requestKeyRef.current = requestKey;
  const epochRef = useRef(0);
  const scopeRef = useRef<RunScope | null>(null);
  // word_stats this run started from; never re-read at the end, since the
  // outbox may already have pushed this run's answers into them.
  const startResumeRef = useRef<unknown[]>([]);
  const admissionRef = useRef<{ scope: RunScope; bank: AnyRow; review: boolean; sessionId: string } | null>(null);
  const pendingEndRef = useRef<{
    scope: RunScope;
    bank: AnyRow;
    review: boolean;
    sessionId: string;
    summary: AnyRow;
    duration: number;
    progressSaved: boolean;
    payload: ReturnType<typeof quizEndPayload>;
  } | null>(null);
  const bankRef = useRef<AnyRow | null>(null);
  const engineRef = useRef<any>(null);
  const outboxRef = useRef<any>(null);
  const pendingCheckRef = useRef<PendingCheck | null>(null);
  const checkAbortRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const authTokenRef = useRef<string | null>(null);
  const startedAtRef = useRef(0);
  const logRef = useRef<AnyRow[]>([]);
  const answerLockRef = useRef(false);
  const advanceLockRef = useRef(false);
  const enterSubmitRef = useRef(false);
  const reloadLockRef = useRef(false);
  const startLockRef = useRef(false);
  const resetLockRef = useRef(false);
  const finishLockRef = useRef(false);
  const retryLockRef = useRef(false);
  const nextButtonRef = useRef<HTMLButtonElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const promptRef = useRef<HTMLParagraphElement | null>(null);
  const summaryHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const reopenButtonRef = useRef<HTMLButtonElement | null>(null);
  const errorBackRef = useRef<HTMLAnchorElement | null>(null);
  const cardCloseRef = useRef<HTMLButtonElement | null>(null);
  const cardReturnFocusRef = useRef<HTMLElement | null>(null);

  const returnTo = useMemo(() => quizReturnTo(querySource), [querySource]);
  const courseLessonId = useMemo(() => quizCourseLessonId(querySource), [querySource]);
  const area = useMemo(() => quizAreaModel(bank, returnTo), [bank, returnTo]);
  // Grammar points read as the bank names them, never the raw key (EXAMDRILL-0073 FR-011); vocab keys are the word.
  const pointLabel = (key: string) => (area.grammar ? displayPointLabel(bank, key) : displayItemKey(key, false));
  if (status !== 'signed-out') heldKeyRef.current = drill && (phase === 'play' || phase === 'finishing') ? requestKey : null;
  const syncUnsaved = useCallback(() => { setUnsaved(Math.max(dirtySeqRef.current.size, Math.max(0, answeredRef.current - ackedRef.current))); }, []);
  const fresh = ownerKey === requestKey;
  const isCurrentScope = useCallback((scope: RunScope) => !scope.disposed
    && scopeRef.current === scope && requestKeyRef.current === scope.key, []);
  const unavailable = useCallback((scope: RunScope, text: string, canRetry = true, needsRefresh = false) => {
    if (!isCurrentScope(scope)) return;
    setMessage(text); setRetryable(canRetry); setRefreshRequired(needsRefresh); setPhase('error'); setCurrent(null); setFeedback(null);
    setCheckState('idle'); setCheckError(''); setPendingValue(undefined); pendingCheckRef.current = null;
  }, [isCurrentScope]);

  const sendKeepalive = useCallback((selectedScope?: RunScope) => {
    const scope = selectedScope || scopeRef.current;
    const admitted = admissionRef.current;
    if (!scope || !isCurrentScope(scope) || admitted?.scope !== scope) return;
    const outbox = scope.outbox;
    const token = authTokenRef.current;
    const payload = outbox?.keepalivePayload();
    if (!payload || !token || !window.api?.base) return;
    try {
      void fetch(`${window.api.base}/api/quiz/sessions/${encodeURIComponent(admitted.sessionId)}/progress`, {
        method: 'POST', keepalive: true,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).then(async (response) => {
        if (!isCurrentScope(scope) || response.ok) return;
        const body = await response.json().catch(() => null);
        if (isCurrentScope(scope)) outbox?.observeFailure({ status: response.status, detail: body?.detail });
      }).catch(() => undefined);
    } catch { /* best effort; a keepalive never acknowledges/removes pending rows */ }
  }, [isCurrentScope]);

  useEffect(() => {
    const onPageHide = () => sendKeepalive();
    window.addEventListener('pagehide', onPageHide);
    return () => { window.removeEventListener('pagehide', onPageHide); };
  }, [sendKeepalive]);

  useEffect(() => {
    if (status !== 'signed-out' || drill === null) return;
    if (drill && heldKeyRef.current) { setSession('expired'); return; }
    window.location.replace('/login');
  }, [status, drill]);

  const finish = useCallback(async (scope: RunScope) => {
    const admitted = admissionRef.current;
    if (finishLockRef.current || !isCurrentScope(scope) || admitted?.scope !== scope) return;
    const engine = engineRef.current;
    const outbox = scope.outbox;
    if (!engine || !outbox || outbox.blockedReason) return;
    finishLockRef.current = true;
    try {
      let progressSaved = await outbox.flush(true);
      if (!isCurrentScope(scope) || outbox.blockedReason) return;
      if (!progressSaved && !admitted.bank.managed) progressSaved = await outbox.flush(true);
      if (!isCurrentScope(scope) || outbox.blockedReason) return;
      const summary = engine.summary();
      const duration = Math.round((Date.now() - startedAtRef.current) / 1000);
      // Ungraded reviews (managed or unmanaged) never write scored totals or lesson completion.
      const persistedSummary = admitted.review ? {} : summary;
      const payload = progressSaved ? quizEndPayload(persistedSummary, duration, true) : null;
      let finalized = false;
      if (payload) {
        try {
          let ended;
          try {
            ended = await scope.api.end(admitted.sessionId, payload);
          } catch {
            if (!isCurrentScope(scope)) return;
            ended = await scope.api.end(admitted.sessionId, payload);
          }
          if (!isCurrentScope(scope)) return;
          finalized = validQuizEnd(ended, admitted.sessionId, admitted.bank, 'completed');
        } catch { /* local summary explicitly reports an unconfirmed save */ }
      }
      if (!isCurrentScope(scope) || outbox.blockedReason) return;
      if (progressSaved && finalized) {
        pendingEndRef.current = null;
        setCanRetryEnd(false);
      } else {
        pendingEndRef.current = {
          scope,
          bank: admitted.bank,
          review: admitted.review,
          sessionId: admitted.sessionId,
          summary,
          duration,
          progressSaved,
          payload: payload ?? quizEndPayload(persistedSummary, duration, true),
        };
        setCanRetryEnd(true);
      }
      setResult(quizResultModel(summary, duration, progressSaved && finalized));
      setCumulative(quizCumulativeModel(startResumeRef.current, summary));
      setReviewRows(buildReviewList(logRef.current)); setWrongOnly(true);
      setPhase('summary'); setCurrent(null); setFeedback(null);
    } finally {
      if (isCurrentScope(scope)) finishLockRef.current = false;
    }
  }, [isCurrentScope]);

  const retryFinalize = useCallback(async () => {
    const pending = pendingEndRef.current;
    if (!pending || retryLockRef.current || finishLockRef.current || !isCurrentScope(pending.scope)
        || pending.scope.outbox?.blockedReason) return;
    retryLockRef.current = true;
    setRetryingEnd(true);
    try {
      let nextProgressSaved = pending.progressSaved;
      if (!nextProgressSaved && pending.scope.outbox) {
        nextProgressSaved = await pending.scope.outbox.flush(true);
        if (!isCurrentScope(pending.scope) || pending.scope.outbox.blockedReason) return;
        if (!nextProgressSaved && !pending.bank.managed) {
          nextProgressSaved = await pending.scope.outbox.flush(true);
          if (!isCurrentScope(pending.scope) || pending.scope.outbox.blockedReason) return;
        }
      }
      const persistedSummary = pending.review ? {} : pending.summary;
      const nextPayload = quizEndPayload(persistedSummary, pending.duration, true);
      pendingEndRef.current = { ...pending, progressSaved: nextProgressSaved, payload: nextPayload };
      if (!nextProgressSaved) return;
      const ended = await pending.scope.api.end(pending.sessionId, nextPayload);
      if (!isCurrentScope(pending.scope)) return;
      const finalized = validQuizEnd(ended, pending.sessionId, pending.bank, 'completed');
      if (finalized) {
        pendingEndRef.current = null;
        setCanRetryEnd(false);
        setSaveUnconfirmed(false);
        setResult(quizResultModel(pending.summary, pending.duration, true));
      }
    } catch { /* keep pendingEndRef intact so the learner can retry saving */ } finally {
      if (isCurrentScope(pending.scope)) {
        retryLockRef.current = false;
        setRetryingEnd(false);
      }
    }
  }, [isCurrentScope]);

  const showNext = useCallback((scope: RunScope) => {
    if (advanceLockRef.current || !isCurrentScope(scope) || scope.outbox?.blockedReason) return;
    if (checkState === 'pending' || checkState === 'retry') return;
    advanceLockRef.current = true; enterSubmitRef.current = false;
    pendingCheckRef.current = null; setCheckState('idle'); setCheckError(''); setPendingValue(undefined);
    const item = engineRef.current?.next?.();
    answerLockRef.current = false; setFeedback(null); setTextAnswer('');
    if (!item) { setCurrent(null); setPhase('finishing'); void finish(scope); return; }
    setCurrent(item); setProgress(engineRef.current.progress()); setQuestionNo((value) => value + 1);
  }, [checkState, finish, isCurrentScope]);

  const startPlay = useCallback(async (selectedBank: AnyRow, review: boolean, scope: RunScope) => {
    if (startLockRef.current || !isCurrentScope(scope)) return;
    if (!quizAdmissionAllowed(selectedBank, review)) {
      unavailable(scope, 'Bài này đang tạm dừng lượt mới. Tiến độ đã có vẫn được giữ.'); return;
    }
    startLockRef.current = true; setStartBusy(true); setMessage('');
    pendingEndRef.current = null; setCanRetryEnd(false); retryLockRef.current = false; setRetryingEnd(false);
    try {
      const started = await scope.api.start(quizStartBody(selectedBank, review, courseLessonId));
      if (!isCurrentScope(scope)) return;
      if (!validQuizStart(started, selectedBank)) {
        unavailable(scope, 'Chưa xác nhận được lượt học đã lưu. Hãy mở lại bài trước khi tiếp tục.'); return;
      }
      let token: string | null = null;
      let authAccount: string | null = null;
      try {
        const session = await (window.getSupabase() as SupabaseClient | null | undefined)?.auth?.getSession?.();
        token = session?.data?.session?.access_token || null;
        authAccount = session?.data?.session?.user?.id || null;
      } catch { /* no token means no unload transport */ }
      if (!isCurrentScope(scope)) return;
      if (selectedBank.managed && (!token || authAccount !== scope.accountId)) {
        unavailable(scope, 'Chưa xác nhận được tài khoản của lượt học. Hãy mở lại bài trước khi tiếp tục.'); return;
      }
      const sessionId = started.session_id;
      const startResume = review ? [] : started.resume;
      const engine = createEngine(quizEngineBank(selectedBank), { resume: startResume, seed: sessionId, serverCheck: true });
      const admitted = { scope, bank: selectedBank, review, sessionId };
      const outbox = new QuizProgressOutbox({
        api: {
          post: (_path: string, body: any) => {
            const stats = Array.isArray(body?.word_stats) ? body.word_stats : [];
            sentRef.current = Array.isArray(body?.attempts) && body.attempts.length ? body.attempts.length : stats.length;
            flushingSeqRef.current = stats
              .map((row: any) => [String(row?.item_key || ''), dirtySeqRef.current.get(String(row?.item_key || '')) ?? 0] as [string, number])
              .filter(([key]: [string, number]) => Boolean(key));
            return scope.api.progress(sessionId, body);
          },
        },
        engine, sessionId, review,
        isActive: () => isCurrentScope(scope) && admissionRef.current === admitted,
        validateAck: selectedBank.managed ? (value: unknown, payload: any) => validQuizProgress(value, selectedBank.managed, payload) : null,
        onBlocked: () => unavailable(scope, 'Tiến độ của lượt này đã được làm lại. Hãy mở lại bài trước khi tiếp tục.'),
        onAcknowledged: (value: any) => {
          if (!isCurrentScope(scope)) return;
          setSaveUnconfirmed(false);
          for (const [key, seq] of flushingSeqRef.current) {
            if ((dirtySeqRef.current.get(key) ?? 0) <= seq) dirtySeqRef.current.delete(key);
          }
          flushingSeqRef.current = [];
          ackedRef.current = dirtySeqRef.current.size === 0
            ? answeredRef.current
            : Math.min(answeredRef.current, ackedRef.current + sentRef.current);
          sentRef.current = 0; syncUnsaved(); setLastSavedAt(new Date());
          if (selectedBank.managed && value?.grammar?.mastery_retained === true) setMasteryRetained(true);
        },
      });
      admissionRef.current = admitted; scope.outbox = outbox;
      engineRef.current = engine; startResumeRef.current = Array.isArray(startResume) ? startResume : []; sessionIdRef.current = sessionId; outboxRef.current = outbox; authTokenRef.current = token;
      startedAtRef.current = Date.now(); logRef.current = [];
      answeredRef.current = 0; ackedRef.current = 0; sentRef.current = 0; dirtySeqRef.current.clear(); flushingSeqRef.current = []; setUnsaved(0); setQuestionNo(0);
      finishLockRef.current = false; answerLockRef.current = false; advanceLockRef.current = false; enterSubmitRef.current = false;
      setPhase('play'); setFeedback(null); setTextAnswer(''); setProgress(engine.progress());
      const item = engine.next();
      if (!item) { setPhase('finishing'); await finish(scope); } else { setCurrent(item); setQuestionNo(1); }
    } catch {
      unavailable(scope, 'Không xác nhận được lượt học mới. Hãy mở lại bài để kiểm tra trước khi tiếp tục.');
    } finally {
      if (isCurrentScope(scope)) { startLockRef.current = false; setStartBusy(false); }
    }
  }, [courseLessonId, finish, isCurrentScope, syncUnsaved, unavailable]);

  useEffect(() => {
    if (!requestKey || drill === null) return;
    const controller = new AbortController();
    const auth = drill ? {
      noRedirect: () => admissionRef.current?.scope === scope,
      onUnauthorized: () => { if (isCurrentScope(scope)) setSession('expired'); },
    } : undefined;
    const scope: RunScope = { key: requestKey, accountId: user!.id, epoch: ++epochRef.current, disposed: false, controller, api: quizPlayerApi(controller.signal, () => isCurrentScope(scope), auth) };
    scopeRef.current = scope;
    setSession('active'); answeredRef.current = 0; ackedRef.current = 0; sentRef.current = 0; dirtySeqRef.current.clear(); flushingSeqRef.current = []; setUnsaved(0); setLastSavedAt(undefined);
    setOwnerKey(requestKey); setPhase('loading'); setMessage(''); setRefreshRequired(false); setCheckState('idle'); setCheckError(''); setPendingValue(undefined); setBank(null); setCurrent(null); setFeedback(null); setMasteryRetained(false); setSaveUnconfirmed(false); setCanRetryEnd(false); setRetryingEnd(false);
    cardReturnFocusRef.current = null;
    setCardKey(null); setResult(null); setReviewRows([]); setWrongOnly(true);
    bankRef.current = null; engineRef.current = null; outboxRef.current = null; admissionRef.current = null; pendingEndRef.current = null;
    pendingCheckRef.current = null; checkAbortRef.current?.abort(); checkAbortRef.current = null;
    sessionIdRef.current = null; authTokenRef.current = null;
    startLockRef.current = false; answerLockRef.current = false; advanceLockRef.current = false; enterSubmitRef.current = false;
    resetLockRef.current = false; finishLockRef.current = false; retryLockRef.current = false; setStartBusy(false); setResetBusy(false);

    (async () => {
      try {
        const ready = await whenGlobalReady(() => !!window.api?.getWith && !!window.api?.postWith && !!window.api?.patchWith && typeof window.getSupabase === 'function', 'Quiz player runtime');
        if (!isCurrentScope(scope)) return;
        if (!ready) { unavailable(scope, 'Không tải được thành phần kết nối. Hãy mở lại bài.'); return; }
        let query;
        // G02-T11: a link that names no bank, or names it more than once, goes
        // back to the exercise list of its skill with a notice.
        const quizParent = new URLSearchParams(querySource).get('skill_area') === 'vocab'
          ? '/vocabulary/hub' : '/grammar/exercises';
        try { query = normalizeQuizQuery(querySource); } catch { leaveForParent(quizParent); return; }
        if (!query.bank && !query.skillArea) { leaveForParent(quizParent); return; }
        let resolution;
        if (query.bank || !query.skillArea) resolution = resolveQuizBank(query, null);
        else {
          const suffix = `?skill_area=${encodeURIComponent(query.skillArea || '')}${query.topicId ? `&topic_id=${encodeURIComponent(query.topicId)}` : ''}`;
          const rows = await scope.api.banks(suffix);
          if (!isCurrentScope(scope)) return;
          resolution = resolveQuizBank(query, rows);
        }
        if (!isCurrentScope(scope)) return;
        if (resolution.kind === 'redirect') { window.location.replace(resolution.href || '/vocabulary/practice'); return; }
        if (resolution.kind === 'error' || !resolution.bankId) { unavailable(scope, resolution.message || 'Không thể xác định bài kiểm tra.', resolution.retryable !== false); return; }
        const loaded = await scope.api.bank(resolution.bankId);
        if (!isCurrentScope(scope)) return;
        const normalized = normalizeQuizBank(loaded, { expectedBankId: resolution.bankId });
        if (!normalized) { unavailable(scope, 'Chưa xác minh được nội dung bài đã lưu. Hãy mở lại bài.'); return; }
        const resume = await scope.api.resume(resolution.bankId);
        if (!isCurrentScope(scope)) return;
        if (!validQuizResume(resume, normalized)) { unavailable(scope, 'Chưa xác minh được tiến độ đã lưu. Hãy mở lại bài.'); return; }
        bankRef.current = normalized; setBank(normalized);
        const snapshot = createEngine(quizEngineBank(normalized), { resume }).progress();
        setProgress(snapshot);
        if (snapshot.total > 0 && snapshot.remaining === 0 || normalized.managed && !normalized.managed.isCurrent
            || !quizAdmissionAllowed(normalized)) { setPhase('gate'); return; }
        await startPlay(normalized, false, scope);
      } catch (error) {
        if (isRefreshRequiredError(error)) { unavailable(scope, REFRESH_REQUIRED_COPY, false, true); return; }
        unavailable(scope, 'Không tải được bài hoặc tiến độ đã lưu. Hãy mở lại để kiểm tra.');
      }
    })();
    return () => {
      checkAbortRef.current?.abort(); checkAbortRef.current = null;
      // An expired run handed to another account sends nothing (FR-013).
      if (sessionStateRef.current !== 'expired') sendKeepalive(scope);
      scope.disposed = true; scope.outbox?.dispose(); controller.abort();
      if (scopeRef.current === scope) scopeRef.current = null;
    };
  }, [querySource, requestKey, drill, reopen, sendKeepalive, startPlay, isCurrentScope, unavailable]);

  // FR-013: the same account is signed in again (here or in another tab), or the
  // network or window comes back: send what the outbox still holds, then go on.
  useEffect(() => {
    if (!drill || session !== 'expired') return undefined;
    let running = false;
    const retry = async () => {
      const scope = scopeRef.current;
      if (running || !scope || !isCurrentScope(scope) || status !== 'signed-in' || user?.id !== scope.accountId) return;
      running = true;
      try {
        try {
          const current = await (window.getSupabase() as SupabaseClient | null | undefined)?.auth?.getSession?.();
          if (current?.data?.session?.user?.id === scope.accountId) authTokenRef.current = current.data.session.access_token || authTokenRef.current;
        } catch { /* the keepalive keeps its old token */ }
        const saved = scope.outbox ? await scope.outbox.flush(true) : true;
        if (!isCurrentScope(scope) || !saved) return;
        syncUnsaved(); setSaveUnconfirmed(false); setSession('active');
      } finally { running = false; }
    };
    void retry();
    window.addEventListener('focus', retry);
    window.addEventListener('online', retry);
    return () => { window.removeEventListener('focus', retry); window.removeEventListener('online', retry); };
  }, [drill, session, status, user?.id, isCurrentScope, syncUnsaved]);

  // FR-012: "‹ Thoát" saves what is left first; the room asks only when answers stay unsaved.
  const flushForExit = useCallback(async () => {
    const scope = scopeRef.current;
    if (scope && isCurrentScope(scope) && admissionRef.current?.scope === scope && scope.outbox) await scope.outbox.flush(true);
    const left = Math.max(dirtySeqRef.current.size, Math.max(0, answeredRef.current - ackedRef.current));
    setUnsaved(left);
    return { unsaved: left };
  }, [isCurrentScope]);
  useEffect(() => {
    if (!drill) return undefined;
    const onOnline = () => { const scope = scopeRef.current; if (scope && isCurrentScope(scope)) void scope.outbox?.flush(true).then(() => syncUnsaved()); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [drill, isCurrentScope, syncUnsaved]);

  useEffect(() => {
    if (feedback && !enterSubmitRef.current) nextButtonRef.current?.focus();
    else if (current?.question?.input === 'text') textInputRef.current?.focus();
    else if (current) promptRef.current?.focus();
  }, [current, feedback]);

  useEffect(() => {
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || !enterSubmitRef.current) return;
      enterSubmitRef.current = false;
      nextButtonRef.current?.focus();
    };
    document.addEventListener('keyup', onKeyUp);
    return () => document.removeEventListener('keyup', onKeyUp);
  }, []);

  useEffect(() => {
    if (phase === 'summary') summaryHeadingRef.current?.focus();
    if (phase === 'error') (reopenButtonRef.current || errorBackRef.current)?.focus();
  }, [phase]);

  useEffect(() => {
    if (!cardKey) return;
    cardCloseRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setCardKey(null);
        return;
      }
      if (event.key !== 'Tab') return;
      const modal = cardCloseRef.current?.closest('[role="dialog"]');
      const focusable = modal ? Array.from(modal.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex="-1"])')) : [];
      if (!focusable.length) return;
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
    return () => document.removeEventListener('keydown', onKey);
  }, [cardKey]);

  useEffect(() => {
    if (!cardKey && cardReturnFocusRef.current) {
      cardReturnFocusRef.current.focus();
      cardReturnFocusRef.current = null;
    }
  }, [cardKey]);

  const runCheck = useCallback(async (pending: PendingCheck) => {
    const { scope } = pending;
    if (!isCurrentScope(scope) || admissionRef.current?.scope !== scope || !engineRef.current) return;
    pendingCheckRef.current = pending;
    setPendingValue(pending.value);
    setCheckState('pending');
    setCheckError('');

    const callController = new AbortController();
    const onScopeAbort = () => callController.abort();
    scope.controller.signal.addEventListener('abort', onScopeAbort, { once: true });
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      callController.abort();
    }, CHECK_TIMEOUT_MS);
    checkAbortRef.current?.abort();
    checkAbortRef.current = callController;

    try {
      const verdict = await scope.api.check(pending.sessionId, {
        client_id: pending.client_id,
        qid: pending.qid,
        answer_given: pending.answer_given,
        response_time_ms: pending.response_time_ms,
        attempt_no: pending.attempt_no,
        review: pending.review,
      }, callController.signal);
      if (!isCurrentScope(scope) || admissionRef.current?.scope !== scope || !engineRef.current) return;
      if (!verdict || typeof verdict.is_correct !== 'boolean') {
        setCheckState('retry');
        setCheckError(CHECK_RETRY_COPY);
        return;
      }
      const response = engineRef.current.applyVerdict(pending.client_id, verdict);
      if (!response) {
        setCheckState('retry');
        setCheckError(CHECK_RETRY_COPY);
        return;
      }
      pendingCheckRef.current = null;
      setCheckState('idle');
      setCheckError('');
      setPendingValue(undefined);
      advanceLockRef.current = false;
      // /check stores quiz_attempts, while dirty word_stats remain unsaved in the
      // outbox until /progress acknowledges them (preserves Codex P2 on #2597).
      if (!pending.review) {
        answeredRef.current += 1;
        dirtySeqRef.current.set(pending.item_key, answeredRef.current);
        syncUnsaved();
      }
      const { question, value } = pending;
      const correctText = correctAnswerText(question, verdict);
      const articleUrl = safeQuizLink(question.article_url);
      const normalizedCardKey = String(pending.item_key || '').toLowerCase();
      const hasCard = Boolean(bankRef.current?.word_cards?.[normalizedCardKey]);
      logRef.current.push({
        qid: question.qid,
        item_key: pending.item_key,
        prompt: stripAudioToken(question.prompt),
        hint: String(question.hint || '').trim() || null,
        given: givenAnswerText(question, value),
        correctText,
        correct: response.correct,
        explain: response.explain || '',
        article_url: articleUrl,
      });
      setFeedback({
        correct: response.correct,
        corrected: response.corrected,
        provisional: response.provisional,
        value,
        answer: verdict.answer,
        accept: verdict.accept,
        correctText,
        givenText: givenAnswerText(question, value),
        explain: response.explain || '',
        articleUrl,
        cardKey: hasCard ? normalizedCardKey : null,
      });
      setProgress(engineRef.current.progress());
      void scope.outbox?.flush(false).then((saved) => {
        if (!saved && isCurrentScope(scope) && !scope.outbox?.blockedReason) setSaveUnconfirmed(true);
      });
    } catch (error) {
      if (!isCurrentScope(scope) || admissionRef.current?.scope !== scope) return;
      const statusCode = (error as { status?: number })?.status;
      const code = errorCodeOf(error);
      if (statusCode === 401) {
        setCheckState('retry');
        setCheckError(CHECK_RETRY_COPY);
        return;
      }
      if (statusCode === 404) {
        engineRef.current?.discardPending?.(pending.client_id);
        pendingCheckRef.current = null;
        unavailable(scope, 'Không tìm thấy bài hoặc phiên học. Hãy mở lại bài.', false);
        return;
      }
      if (statusCode === 409 && code === 'review_needs_attempt') {
        engineRef.current?.discardPending?.(pending.client_id, { skip: true });
        pendingCheckRef.current = null;
        setCheckState('review_needs_attempt');
        setCheckError(CHECK_REVIEW_MISSING_COPY);
        return;
      }
      if (statusCode === 409 && code === 'grammar_reset_stale') {
        engineRef.current?.discardPending?.(pending.client_id);
        pendingCheckRef.current = null;
        setCheckState('idle');
        setCheckError('');
        setPendingValue(undefined);
        scope.outbox?.observeFailure(error);
        unavailable(scope, 'Tiến độ của lượt này đã được làm lại. Hãy mở lại bài trước khi tiếp tục.');
        return;
      }
      if (statusCode === 409 && (code === 'grammar_revision_mismatch' || code === 'grammar_text_match_policy_required')) {
        engineRef.current?.discardPending?.(pending.client_id);
        pendingCheckRef.current = null;
        unavailable(scope, REFRESH_REQUIRED_COPY, false, true);
        return;
      }
      if (statusCode === 409 && (code === 'client_id_conflict' || code === 'check_not_for_course')) {
        engineRef.current?.discardPending?.(pending.client_id);
        pendingCheckRef.current = null;
        unavailable(scope, code === 'check_not_for_course' ? 'Bài học này không dùng chấm từng câu. Hãy mở lại từ lớp học.' : 'Lượt trả lời không còn khớp. Hãy mở lại bài để tiếp tục.', true);
        return;
      }
      if (statusCode === 409 && (code === 'session_ended' || code === 'grammar_session_closed' || !code)) {
        engineRef.current?.discardPending?.(pending.client_id);
        pendingCheckRef.current = null;
        setCheckState('ended');
        setCheckError(CHECK_ENDED_COPY);
        return;
      }
      if (statusCode === 409) {
        // Any other refusal is final for this answer: sending it again cannot succeed.
        engineRef.current?.discardPending?.(pending.client_id);
        pendingCheckRef.current = null;
        unavailable(scope, 'Lượt trả lời không còn khớp. Hãy mở lại bài để tiếp tục.', true);
        return;
      }
      if (statusCode === 422) {
        engineRef.current?.discardPending?.(pending.client_id);
        pendingCheckRef.current = null;
        setCheckState('unknown_q');
        setCheckError(CHECK_UNKNOWN_Q_COPY);
        return;
      }
      if (timedOut || !statusCode || statusCode >= 500) {
        setCheckState('retry');
        setCheckError(CHECK_RETRY_COPY);
        return;
      }
      setCheckState('retry');
      setCheckError(CHECK_RETRY_COPY);
    } finally {
      window.clearTimeout(timer);
      scope.controller.signal.removeEventListener('abort', onScopeAbort);
      if (checkAbortRef.current === callController) checkAbortRef.current = null;
    }
  }, [isCurrentScope, syncUnsaved, unavailable]);

  const submitAnswer = (value: unknown) => {
    const scope = scopeRef.current;
    const admitted = admissionRef.current;
    if (answerLockRef.current || !current || !engineRef.current || !scope || !isCurrentScope(scope)
        || !admitted || admitted.scope !== scope || scope.outbox?.blockedReason) return;
    if (checkState !== 'idle') return;
    answerLockRef.current = true;
    const recorded = engineRef.current.recordAnswer(value);
    if (!recorded) { answerLockRef.current = false; return; }
    void runCheck({
      scope,
      sessionId: admitted.sessionId,
      review: admitted.review,
      question: current.question,
      item_key: current.item_key,
      value,
      ...recorded,
    });
  };

  // Reopening reads the saved progress again, so send what is still waiting first.
  const reloadAfterCheck = async () => {
    const scope = scopeRef.current;
    if (!scope || reloadLockRef.current) return;
    reloadLockRef.current = true;
    try {
      if (scope.outbox && !scope.outbox.blockedReason) {
        await Promise.race([scope.outbox.flush(true), new Promise((resolve) => { window.setTimeout(resolve, RELOAD_SAVE_MS); })]);
      }
    } finally { reloadLockRef.current = false; }
    if (!isCurrentScope(scope)) return;
    scope.outbox?.dispose();
    setReopen((value) => value + 1);
  };

  const retryCheck = () => {
    if (!pendingCheckRef.current || checkState !== 'retry') return;
    void runCheck(pendingCheckRef.current);
  };

  const skipUnansweredReview = () => {
    const scope = scopeRef.current;
    if (!scope || checkState !== 'review_needs_attempt') return;
    pendingCheckRef.current = null;
    setCheckState('idle');
    setCheckError('');
    setPendingValue(undefined);
    advanceLockRef.current = false;
    const item = engineRef.current?.next?.();
    answerLockRef.current = false; setFeedback(null); setTextAnswer('');
    if (!item) { setCurrent(null); setPhase('finishing'); void finish(scope); return; }
    setCurrent(item); setProgress(engineRef.current.progress()); setQuestionNo((value) => value + 1);
  };

  const resetProgress = async () => {
    const currentBank = bankRef.current;
    const scope = scopeRef.current;
    if (resetLockRef.current || !currentBank || !scope || !isCurrentScope(scope)
        || currentBank.managed && (!currentBank.managed.isCurrent || !currentBank.grammar.new_starts_enabled)) return;
    // The exam-room branch asks in its own in-page box before calling this (FR-010).
    if (!drill && !window.confirm('Xóa toàn bộ tiến độ “đã thuộc” của bài này và làm lại từ đầu?')) return;
    resetLockRef.current = true; setResetBusy(true); setMessage('');
    try {
      let confirmed = false;
      try {
        const ack = await scope.api.reset(currentBank.bank.id);
        if (!isCurrentScope(scope)) return;
        confirmed = validQuizReset(ack, currentBank);
      } catch {
        if (!isCurrentScope(scope)) return;
        // Preserve the old unmanaged reset reconciliation only. Managed reset
        // needs its actual ACK and cannot be inferred from an empty cache.
        if (!currentBank.managed) {
          const resume = await scope.api.resume(currentBank.bank.id);
          if (!isCurrentScope(scope)) return;
          confirmed = Array.isArray(resume) && resume.length === 0;
        }
      }
      if (!confirmed) { setMessage('Không xác nhận được việc xóa tiến độ. Hãy mở lại bài để kiểm tra trước khi tiếp tục.'); return; }
      if (!currentBank.managed) { await startPlay(currentBank, false, scope); return; }
      const loaded = await scope.api.bank(currentBank.bank.id);
      if (!isCurrentScope(scope)) return;
      const refreshed = normalizeQuizBank(loaded, { expectedBankId: currentBank.bank.id });
      if (!refreshed || currentBank.managed && (!refreshed.managed
          || refreshed.managed.revision !== currentBank.managed.revision || !refreshed.managed.isCurrent)) {
        unavailable(scope, 'Chưa xác minh được bài sau khi làm lại. Hãy mở lại bài.'); return;
      }
      const resume = await scope.api.resume(currentBank.bank.id);
      if (!isCurrentScope(scope)) return;
      if (!validQuizResume(resume, refreshed)) { unavailable(scope, 'Chưa xác minh được tiến độ sau khi làm lại. Hãy mở lại bài.'); return; }
      bankRef.current = refreshed; setBank(refreshed);
      const snapshot = createEngine(quizEngineBank(refreshed), { resume }).progress();
      setProgress(snapshot);
      if (!quizAdmissionAllowed(refreshed) || snapshot.total > 0 && snapshot.remaining === 0) { setPhase('gate'); return; }
      await startPlay(refreshed, false, scope);
    } catch (error) {
      if (isRefreshRequiredError(error)) { unavailable(scope, REFRESH_REQUIRED_COPY, false, true); return; }
      unavailable(scope, 'Chưa xác minh được bài sau khi làm lại. Hãy mở lại bài trước khi tiếp tục.');
    } finally {
      if (isCurrentScope(scope)) { resetLockRef.current = false; setResetBusy(false); }
    }
  };

  const openCard = (key: string, target: HTMLElement) => {
    cardReturnFocusRef.current = target;
    setCardKey(key);
  };

  const question = current?.question;
  const options = question?.input === 'choice' ? (question.options || []) : (question?.segments || []);
  const answerOrder = question?.input === 'choice'
    ? shuffledAnswerIndices(options.length, `${sessionIdRef.current || ''}:${question.qid || ''}`)
    : options.map((_: unknown, index: number) => index);
  const progressPercent = progress.total ? Math.round((progress.mastered / progress.total) * 100) : 0;
  const visibleReviews = wrongOnly ? reviewRows.filter((row) => row.wrongCount > 0) : reviewRows;
  const selectedCard = cardKey ? bank?.word_cards?.[cardKey] : null;
  const hasWordCards = Boolean(!area.grammar && bank?.word_cards && Object.keys(bank.word_cards).length > 0);
  const liveVocabOwnerKey = status === 'signed-in' && user?.id ? user.id : null;
  const legacyVocabBank = useReviewVocabBank(drill === false && hasWordCards, liveVocabOwnerKey);
  const selectedCardSave = wordCardSavePayload(selectedCard, cardKey);

  if (!requestKey || !fresh || status === 'initial-loading' || drill === null) return <QuizPlayerLoading />;

  const checkBusy = checkState === 'pending';
  const checkBlocked = checkState !== 'idle';
  const isDisabledOption = Boolean(feedback) || checkBlocked;
  const optionMark = (isCorrect: boolean, isWrong: boolean) => (isCorrect ? '✓' : isWrong ? '✗' : '');

  if (drill) {
    // Answers waiting in the outbox (below the batch size or in flight) are not
    // saved yet: the bar says "saving", never "saved" (Codex P2 on #2597).
    const saveStatus: ExamRoomSaveStatus = unsaved > 0 && (saveUnconfirmed || session === 'expired')
      ? { state: 'retrying', unsaved, lastSavedAt }
      : unsaved > 0 ? { state: 'saving', lastSavedAt }
        : lastSavedAt ? { state: 'saved', lastSavedAt } : { state: 'idle' };
    return (
      <Suspense fallback={<QuizPlayerLoading />}>
      <QuizRoom
        phase={phase}
        ownerKey={scopeRef.current?.accountId || user?.id || ''}
        vocabOwnerKey={liveVocabOwnerKey}
        sessionKey={sessionIdRef.current || `quiz:${querySource}`}
        message={message}
        retryable={retryable}
        refreshRequired={refreshRequired}
        checkState={checkState}
        checkError={checkError}
        pendingValue={pendingValue}
        bank={bank}
        area={area}
        question={question || null}
        itemKey={current?.item_key || ''}
        answerOrder={answerOrder}
        options={options}
        feedback={feedback}
        textAnswer={textAnswer}
        questionNo={questionNo}
        progress={progress}
        result={result}
        reviewRows={reviewRows}
        review={Boolean(admissionRef.current?.review)}
        masteryRetained={masteryRetained}
        saveUnconfirmed={saveUnconfirmed}
        canRetryEnd={canRetryEnd}
        retryingEnd={retryingEnd}
        pending={unsaved}
        saveStatus={saveStatus}
        session={session}
        startBusy={startBusy}
        resetBusy={resetBusy}
        instruction={question ? instruction(question) : ''}
        renderText={(value) => <FormattedText value={value} />}
        formatDuration={formatDuration}
        stringList={stringList}
        onText={setTextAnswer}
        onAnswer={submitAnswer}
        onTextEnter={() => { enterSubmitRef.current = true; submitAnswer(textAnswer); }}
        onRetryCheck={retryCheck}
        onSkipUnanswered={skipUnansweredReview}
        onReloadAfterCheck={() => void reloadAfterCheck()}
        onReloadPage={() => window.location.reload()}
        onNext={() => scopeRef.current && showNext(scopeRef.current)}
        onReopen={() => { scopeRef.current?.outbox?.dispose(); setReopen((value) => value + 1); }}
        onContinueLegacy={() => bankRef.current && scopeRef.current && void startPlay(bankRef.current, false, scopeRef.current)}
        onReview={() => bankRef.current && scopeRef.current && void startPlay(bankRef.current, true, scopeRef.current)}
        onReset={resetProgress}
        onRetryEnd={retryFinalize}
        flush={flushForExit}
        nextButtonRef={nextButtonRef}
        reopenButtonRef={reopenButtonRef}
        textInputRef={textInputRef}
        promptRef={promptRef}
        summaryHeadingRef={summaryHeadingRef}
      />
      </Suspense>
    );
  }

  return (
    <QuizFrame active={area.active}>
      <main className="qz-shell">
        <header className="subpage-header">
          <div className="subpage-header__lhs">
            <a className="subpage-header__back" href={area.backHref}><span aria-hidden="true">←</span><span>{area.backLabel}</span></a>
          </div>
        </header>

        {phase === 'loading' ? <p className="qz-muted qz-loading">Đang tải bài kiểm tra…</p> : null}
        {phase === 'error' ? <div className="qz-error" role="alert"><h1 ref={reopenButtonRef as any} tabIndex={-1}>Không thể mở bài</h1><p>{message}</p><div className="qz-actions">{refreshRequired ? <button type="button" className="av-button av-button-primary" onClick={() => window.location.reload()}>Tải lại trang</button> : retryable ? <button ref={reopenButtonRef} type="button" className="av-button av-button-primary" onClick={() => { scopeRef.current?.outbox?.dispose(); setReopen((value) => value + 1); }}>Mở lại bài</button> : null}<a ref={errorBackRef} className={`av-button ${retryable || refreshRequired ? 'av-button-secondary' : 'av-button-primary'}`} href={area.backHref}>Quay lại</a></div></div> : null}

        {phase === 'gate' ? (
          <section className="qz-gate" aria-labelledby="qz-gate-title">
            <p className="qz-eyebrow">Quick Check · Tiến độ</p>
            {bank?.managed?.isCurrent ? <p className="qz-muted">Bản đã sửa</p> : null}
            <h1 id="qz-gate-title">{bank?.managed && !bank.managed.isCurrent ? 'Bài Grammar trước khi sửa' : progress.remaining > 0 ? 'Bài đang tạm dừng lượt mới' : area.grammar ? '🎉 Bạn đã nắm trọn vẹn các điểm ngữ pháp của bài này!' : '🎉 Bạn đã thuộc trọn vẹn bộ từ này!'}</h1>
            <p>{bank?.managed && !bank.managed.isCurrent ? 'Phần đã làm và tiến độ của bản này được giữ nguyên. Bạn có thể tiếp tục phần còn lại hoặc mở bản đã sửa như một lượt học riêng.' : progress.remaining > 0 ? 'Tiến độ đã có vẫn được giữ. Bạn có thể mở lại bài để kiểm tra khi lượt mới hoạt động trở lại.' : area.grammar ? 'Ôn tập lại để củng cố, hoặc làm lại từ đầu nếu muốn kiểm tra nghiêm ngặt lại toàn bộ bài.' : 'Ôn tập lại để củng cố trí nhớ, hoặc làm lại từ đầu nếu muốn kiểm tra nghiêm ngặt lại toàn bộ danh sách.'}</p>
            <div className="qz-actions">
              {bank?.managed && !bank.managed.isCurrent && bank.grammar.can_continue_legacy && progress.remaining > 0 ? <button type="button" className="av-button av-button-primary" disabled={startBusy || resetBusy} onClick={() => bankRef.current && scopeRef.current && void startPlay(bankRef.current, false, scopeRef.current)}>{startBusy ? 'Đang tạo phiên…' : 'Tiếp tục bản trước'}</button> : null}
              {progress.remaining === 0 ? <button type="button" className="av-button av-button-primary" disabled={startBusy || resetBusy || !quizAdmissionAllowed(bank, true)} onClick={() => bankRef.current && scopeRef.current && void startPlay(bankRef.current, true, scopeRef.current)}>{startBusy ? 'Đang tạo phiên…' : '🔁 Ôn tập lại'}</button> : null}
              {progress.remaining === 0 && (!bank?.managed || bank.managed.isCurrent) ? <button type="button" className="av-button av-button-secondary" disabled={startBusy || resetBusy || bank?.managed && !bank.grammar.new_starts_enabled} onClick={() => void resetProgress()}>{resetBusy ? 'Đang xác nhận…' : '♻️ Làm lại từ đầu'}</button> : null}
              {bank?.managed && !bank.managed.isCurrent ? <a className="av-button av-button-secondary" href={quizCorrectedBankHref(bank.managed.currentBankId, area.lessonBackHref)}>Mở bản đã sửa</a> : null}
              {progress.remaining > 0 && bank?.managed?.isCurrent ? <button type="button" className="av-button av-button-secondary" onClick={() => setReopen((value) => value + 1)}>Mở lại bài</button> : null}
              {area.lessonBackHref ? <a className="av-button av-button-secondary" href={area.lessonBackHref}>{area.lessonBackLabel}</a> : null}
            </div>
            {message ? <p className="qz-inline-error" role="alert">{message}</p> : null}
          </section>
        ) : null}

        {phase === 'play' && question ? (
          <section aria-labelledby="qz-title">
            <div className="qz-head"><h1 id="qz-title">{bank?.bank?.title || 'Quick Check'}</h1><span className="qz-count">{area.progressPrefix}{progress.mastered}/{progress.total}</span></div>
            {bank?.managed?.isCurrent ? <p className="qz-muted">Bản đã sửa</p> : null}
            {admissionRef.current?.review && bank?.managed ? <p role="status" className="qz-muted">Ôn tập: các câu trả lời trong lượt này không thay đổi tiến độ đã lưu.</p> : null}
            {bank?.managed && !bank.managed.isCurrent ? <p className="qz-muted">Bạn đang tiếp tục bản trước. Tiến độ được giữ riêng với <a href={quizCorrectedBankHref(bank.managed.currentBankId, area.lessonBackHref)}>bản đã sửa</a>.</p> : null}
            {masteryRetained ? <p role="status" className="qz-muted">Các câu trả lời của lượt này được ghi vào lịch sử. Tiến độ đã hoàn tất từ lượt khác được giữ nguyên; số đếm ở đây là phần bạn đang làm trong lượt này.</p> : null}
            {saveUnconfirmed ? <p role="status" className="qz-inline-error">Chưa xác nhận lưu phần vừa làm. Kết quả đang hiển thị là kết quả của lượt này trên trang.</p> : null}
            <div className="qz-track" role="progressbar" aria-label="Tiến độ bài" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}><div className="qz-bar" style={{ width: `${progressPercent}%` }} /></div>
            <p className="qz-sub">{area.grammar ? 'Trả lời đúng mỗi điểm ngữ pháp ở nhiều dạng câu (có ít nhất 1 câu tự gõ) để được tính là nắm — bài sẽ tự lặp lại điểm bạn còn sai.' : 'Trả lời đúng mỗi từ ở nhiều dạng câu (có ít nhất 1 câu tự gõ) để được tính là thuộc — bài sẽ tự lặp lại từ bạn còn sai.'}</p>
            <article className="av-card qz-card" aria-busy={checkBusy ? 'true' : undefined}>
              {question.audio_url || String(question.prompt || '').includes('{{audio}}') ? <VocabularyAudioButton key={current.item_key} url={safeQuizLink(question.audio_url)} say={current.item_key} label="🔊 Nghe" className="av-button av-button-secondary av-button-sm qz-audio">🔊 Nghe</VocabularyAudioButton> : null}
              <p ref={promptRef} tabIndex={-1} className="qz-prompt"><FormattedText value={stripAudioToken(question.prompt)} /></p>
              {question.hint ? <p className="qz-hint">💡 <FormattedText value={question.hint} /></p> : null}
              <p className="qz-instr">{instruction(question)}</p>

              {question.input === 'choice' || question.input === 'syllable' ? (
                <div className={question.input === 'choice' ? 'qz-options' : 'qz-chips'}>
                  {answerOrder.map((originalIndex: number) => {
                    const isCorrect = Boolean(feedback && originalIndex === feedback.answer);
                    const isWrong = Boolean(feedback && feedback.value === originalIndex && !feedback.correct);
                    const isSelected = !feedback && checkBlocked && pendingValue === originalIndex;
                    return <button key={`${question.qid}:${originalIndex}`} type="button" className={`qz-opt${question.input === 'syllable' ? ' qz-chip' : ''}${isCorrect ? ' is-correct' : ''}${isWrong ? ' is-wrong' : ''}`} aria-pressed={isSelected || undefined} disabled={isDisabledOption} onClick={() => submitAnswer(originalIndex)}><span><FormattedText value={options[originalIndex]} /></span><span className="qz-opt__mark">{optionMark(isCorrect, isWrong)}</span></button>;
                  })}
                </div>
              ) : null}
              {question.input === 'boolean' ? (
                <div className="qz-bool">
                  {([['Đúng', true], ['Sai', false]] as const).map(([label, value]) => {
                    const correctValue = feedback ? (feedback.answer === 1 || feedback.answer === true) : null;
                    const isCorrect = Boolean(feedback && value === correctValue);
                    const isWrong = Boolean(feedback && feedback.value === value && !feedback.correct);
                    const isSelected = !feedback && checkBlocked && pendingValue === value;
                    return <button key={label} type="button" className={`qz-opt${isCorrect ? ' is-correct' : ''}${isWrong ? ' is-wrong' : ''}`} aria-pressed={isSelected || undefined} disabled={isDisabledOption} onClick={() => submitAnswer(value)}><span>{label}</span><span className="qz-opt__mark">{optionMark(isCorrect, isWrong)}</span></button>;
                  })}
                </div>
              ) : null}
              {question.input === 'text' ? (
                <div className="qz-text-answer"><input {...((typeof question.accepts_vietnamese === 'boolean' ? question.accepts_vietnamese : acceptsVietnameseAnswer(question.accept)) ? VIETNAMESE_ANSWER_INPUT_PROPS : EXAM_TEXT_INPUT_PROPS)} ref={textInputRef} aria-label="Đáp án của bạn" className={`qz-input${feedback ? feedback.correct ? ' is-correct' : ' is-wrong' : ''}`} type="text" value={textAnswer} disabled={isDisabledOption} onChange={(event) => setTextAnswer(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && textAnswer.trim() && !isDisabledOption) { enterSubmitRef.current = true; submitAnswer(textAnswer); } }} /><button type="button" className="av-button av-button-primary" disabled={!textAnswer.trim() || isDisabledOption} onClick={() => submitAnswer(textAnswer)}>{checkBusy ? 'Đang chấm…' : 'Kiểm tra'}</button></div>
              ) : null}
              {question.input === 'text' && !(typeof question.accepts_vietnamese === 'boolean' ? question.accepts_vietnamese : acceptsVietnameseAnswer(question.accept)) ? <p className="lr-telex-hint" role="status">{hasVietnameseLetters(textAnswer) ? TELEX_WARNING_TEXT : ''}</p> : null}

              <div aria-live="polite" className="qz-check-live">
                {checkBusy ? <p role="status" className="qz-muted">Đang chấm</p> : null}
                {checkState === 'retry' ? (
                  <div className="qz-feedback" role="alert">
                    <p>{checkError || CHECK_RETRY_COPY}</p>
                    <div className="qz-actions"><button type="button" className="av-button av-button-primary" onClick={retryCheck}>Thử lại</button></div>
                  </div>
                ) : null}
                {checkState === 'ended' || checkState === 'unknown_q' ? (
                  <div className="qz-feedback" role="alert">
                    <p>{checkError}</p>
                    <div className="qz-actions"><button type="button" className="av-button av-button-primary" onClick={() => void reloadAfterCheck()}>Tải lại</button></div>
                  </div>
                ) : null}
                {checkState === 'review_needs_attempt' ? (
                  <div className="qz-feedback" role="status">
                    <p>{checkError || CHECK_REVIEW_MISSING_COPY}</p>
                    <div className="qz-actions"><button type="button" className="av-button av-button-primary" onClick={skipUnansweredReview}>Câu tiếp</button></div>
                  </div>
                ) : null}
              </div>

              {feedback ? (
                <div className={`qz-feedback ${feedback.correct ? 'ok' : 'no'}`} role="status">
                  <strong>{feedback.correct ? '✓ Chính xác' : '✗ Chưa đúng'}</strong>
                  {!feedback.correct && feedback.correctText ? <p>Đáp án đúng: <b><FormattedText value={feedback.correctText} /></b></p> : null}
                  {feedback.correct && feedback.corrected ? <p>Đáp án chuẩn: <b><FormattedText value={feedback.corrected} /></b></p> : null}
                  {feedback.explain ? <p><FormattedText value={feedback.explain} /></p> : null}
                  {feedback.correct && feedback.provisional ? <p>Đã ghi nhận ✓ — trả lời đúng thêm 1 câu dạng khác của {area.grammar ? 'điểm này' : 'từ này'} để được tính vào tiến độ.</p> : null}
                  {!feedback.correct && feedback.articleUrl ? <p><a href={feedback.articleUrl} target="_blank" rel="noopener noreferrer">📖 Ôn lại bài</a></p> : null}
                  {feedback.cardKey ? <button type="button" className="qz-cardlink" onClick={(event) => openCard(feedback.cardKey!, event.currentTarget)}>📇 Xem nhanh thẻ từ</button> : null}
                  <div className="qz-actions"><button ref={nextButtonRef} type="button" className="av-button av-button-primary" onClick={() => scopeRef.current && showNext(scopeRef.current)}>Tiếp →</button></div>
                </div>
              ) : null}
            </article>
          </section>
        ) : null}

        {phase === 'finishing' ? <div className="qz-finishing" role="status"><span className="spinner" aria-hidden="true" /><p>Đang lưu phần tiến độ cuối và tổng kết phiên…</p></div> : null}

        {phase === 'summary' && result ? (
          <section aria-labelledby="qz-summary-title">
            <p className="qz-eyebrow">Quick Check · Kết quả phiên</p>
            <h1 ref={summaryHeadingRef} tabIndex={-1} id="qz-summary-title">🎉 Hoàn tất phiên!</h1>
            <div className="qz-result-tiles"><div><span>⏱ Thời gian</span><strong>{formatDuration(result.durationSeconds)}</strong></div><div><span>Số câu đã làm</span><strong>{result.totalQuestions}</strong></div><div><span>{area.masteredNoun}</span><strong>{result.mastered}<small>/{result.total}</small></strong></div></div>
            <article className="av-card qz-card"><h2>{cumulative ? 'Lượt này' : 'Hiệu suất'}</h2><div className="qz-result-row"><span>Độ chính xác</span><strong>{result.accuracy}%</strong></div><div className="qz-track"><div className="qz-bar" style={{ width: `${result.accuracy}%` }} /></div><div className="qz-result-row"><span>Đúng / Sai</span><span><b className="is-success">{result.totalCorrect}</b> · <b className="is-error">{result.totalWrong}</b></span></div>{cumulative ? <p className="qz-muted">Tính cả các lần trước trong bài này: đúng {cumulative.correct}, sai {cumulative.wrong}</p> : null}{result.hardest?.key && result.hardest.attempts > 1 ? <div className="qz-result-row"><span>{area.hardestNoun}</span><b>{pointLabel(result.hardest.key)} · {result.hardest.attempts} lần</b></div> : null}</article>
            {result.carriedKeys.length ? <article className="av-card qz-card"><h2>Cần ôn lại ({result.carriedKeys.length})</h2><div className="qz-chips">{result.carriedKeys.map((key: string) => { const normalized = key.toLowerCase(); const hasCard = Boolean(bank?.word_cards?.[normalized]); return hasCard ? <button type="button" className="qz-chip qz-res-chip" key={key} onClick={(event) => openCard(normalized, event.currentTarget)}>{pointLabel(key)}</button> : <span className="qz-chip" key={key}>{pointLabel(key)}</span>; })}</div></article> : null}
            {reviewRows.length ? <article className="av-card qz-card"><div className="qz-review-head"><h2>Xem lại bài làm</h2><button type="button" className="av-button av-button-secondary av-button-sm" onClick={() => setWrongOnly((value) => !value)}>{wrongOnly ? `Hiện tất cả (${reviewRows.length})` : `Chỉ câu sai (${reviewRows.filter((row) => row.wrongCount > 0).length})`}</button></div>{visibleReviews.length ? visibleReviews.map((row) => <div className={`qz-review-item ${!row.correct ? 'is-wrong' : row.wrongCount ? 'is-fixed' : 'is-right'}`} key={row.qid}><strong><FormattedText value={row.prompt} /></strong>{row.hint ? <p>💡 <FormattedText value={row.hint} /></p> : null}{row.wrongCount > 0 && row.correct && row.wrongGiven != null ? <p>Từng trả lời sai: <b className="is-error"><FormattedText value={row.wrongGiven} /></b> ✗{row.wrongCount > 1 ? ` (sai ${row.wrongCount} lần)` : ''}</p> : null}<p>{row.wrongCount > 0 && row.correct ? 'Sau đó trả lời đúng' : 'Bạn trả lời'}: <b className={row.correct ? 'is-success' : 'is-error'}><FormattedText value={row.given} /></b> {row.correct ? '✓' : '✗'}</p>{!row.correct && row.correctText ? <p>Đáp án đúng: <b className="is-success"><FormattedText value={row.correctText} /></b></p> : null}{row.explain ? <p><FormattedText value={row.explain} /></p> : null}{safeQuizLink(row.article_url) ? <p><a href={safeQuizLink(row.article_url)!} target="_blank" rel="noopener noreferrer">📖 Ôn lại bài</a></p> : null}</div>) : <p className="qz-muted">🎉 Không sai câu nào trong phiên này.</p>}</article> : null}
            {!result.saved ? (
              <div className="qz-save-warning" role="alert">
                <strong>⚠ Chưa xác nhận lưu hết tiến độ</strong>
                <p>Một phần tiến độ hoặc trạng thái kết thúc chưa được máy chủ xác nhận. Hãy thử lưu lại hoặc tải lại trang thống kê trước khi làm lại.</p>
                {canRetryEnd ? (
                  <div className="qz-actions">
                    <button type="button" className="av-button av-button-secondary av-button-sm" disabled={retryingEnd} onClick={() => void retryFinalize()}>
                      {retryingEnd ? 'Đang lưu lại…' : 'Thử lưu lại'}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="qz-actions">
              {area.lessonBackHref ? <a className="av-button av-button-primary" href={area.lessonBackHref}>{area.lessonBackLabel}</a> : null}
              <a className={area.lessonBackHref ? 'av-button av-button-secondary' : 'av-button av-button-primary'} href={area.backHref}>{area.summaryBackLabel}</a>
              <a className="av-button av-button-secondary" href={area.statsHref}>📊 Thống kê của tôi</a>
            </div>
          </section>
        ) : null}
      </main>

      {selectedCard ? (
        <div className="av-modal-backdrop qz-dialog" role="dialog" aria-modal="true" aria-labelledby="qz-card-title" onMouseDown={(event) => { if (event.target === event.currentTarget) setCardKey(null); }}>
          <div className="av-modal">
            <div className="av-modal-header"><div><p className="qz-eyebrow">Xem nhanh thẻ từ</p><h2 id="qz-card-title" className="av-modal-title">{selectedCard.headword || cardKey}</h2>{selectedCard.pronunciation || selectedCard.syllables ? <code className="qz-ipa">{selectedCard.pronunciation || selectedCard.syllables}</code> : null}</div><button ref={cardCloseRef} type="button" className="qz-dialog-close" aria-label="Đóng" onClick={() => setCardKey(null)}>×</button></div>
            <div className="av-modal-body"><p className="qz-card-meta">{[selectedCard.part_of_speech, selectedCard.level, selectedCard.register].filter(Boolean).join(' · ')}</p>{selectedCard.definition_vi || selectedCard.gloss_vi ? <p className="qz-card-definition"><FormattedText value={selectedCard.definition_vi || selectedCard.gloss_vi} /></p> : null}{selectedCard.definition_en ? <p className="qz-card-definition-en"><FormattedText value={selectedCard.definition_en} /></p> : null}<div className="qz-actions"><VocabularyAudioButton url={safeQuizLink(selectedCard.audio_headword)} say={selectedCard.headword || cardKey} label="🔊 Nghe phát âm" className="av-button av-button-secondary av-button-sm">🔊 Nghe phát âm</VocabularyAudioButton><ReviewVocabSaveButton bank={legacyVocabBank} entry={selectedCardSave.entry} contextSentence={selectedCardSave.contextSentence} /></div>{selectedCard.example ? <div className="qz-example"><div><b>Ví dụ</b> <VocabularyAudioButton url={safeQuizLink(selectedCard.audio_example)} say={selectedCard.example} label="Nghe câu ví dụ" className="qz-inline-audio">🔊 Nghe</VocabularyAudioButton></div><p><FormattedText value={selectedCard.example} /></p></div> : null}{[['Cụm từ thường gặp', selectedCard.collocations], ['Đồng nghĩa', selectedCard.synonyms], ['Trái nghĩa', selectedCard.antonyms], ['Họ từ', selectedCard.word_family], ['Từ liên quan', selectedCard.related_words]].map(([label, value]) => { const rows = stringList(value); return rows.length ? <div className="qz-card-section" key={String(label)}><h3>{label}</h3><div className="qz-chips">{rows.map((row) => <span className="qz-chip" key={row}>{row}</span>)}</div></div> : null; })}{selectedCard.common_error ? <div className="qz-note is-warning"><b>⚠️ Lỗi thường gặp</b><p><FormattedText value={selectedCard.common_error} /></p></div> : null}{selectedCard.memory_hook ? <div className="qz-note is-tip"><b>💡 Mẹo ghi nhớ</b><p><FormattedText value={selectedCard.memory_hook} /></p></div> : null}</div>
            <div className="av-modal-footer"><button type="button" className="av-button av-button-secondary" onClick={() => setCardKey(null)}>Đóng</button></div>
          </div>
        </div>
      ) : null}
    </QuizFrame>
  );
}
