'use client';

import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAuth } from '@/lib/auth/auth-provider';
import type { ApiGetJson } from '@/lib/openapi-contract';
import type { AuthStatus } from '@/lib/auth/auth-provider';
import { ListeningSourceBlock } from '@/components/listening-source-block';
import { ListeningQuestionAudio, pauseOtherListeningAudio } from '@/components/listening-question-audio';
import { ListeningSourceSupplement } from '@/components/listening-source-supplement';
import type { components } from '@/types/api';
import { ListeningSourceExplanation } from '@/components/listening-source-explanation';
import { programmeLessonPath } from '@/lib/listening-programme-navigation.mjs';
import type { ListeningSourceBlockWire, ListeningSourceResponseFieldWire } from '@/lib/listening-source-collection-api';
import { readSourceGapAnswers, writeSourceGapAnswers, displaySourceAnswer, displaySourceReferenceAnswer } from '@/lib/listening-source-responses.mjs';
import { listeningProgrammeLessonHref, listeningProgrammeResultHref } from '@/lib/listening-library-context.mjs';
import { createProgrammeAnswerDraftStore, createProgrammeAnswerWriteQueue, createProgrammeResaveSchedule, createProgrammeSaveStatusTracker, isTransientSaveError, LISTENING_PRACTICE_SURFACE, migrateLegacyProgrammeDraft, PROGRAMME_RESAVE_DELAYS_MS, programmeAnswerFlushEntries, programmeUnconfirmedEntries, resolveLegacyDraftChoice, retireLegacyAnswer } from '@/lib/listening-programme-answer-queue.mjs';
import { useExamRoomFlag } from '@/lib/exam-room/use-exam-room-flag';
import { clearForeignLocalCopies, clearLocalCopy, planLocalCopyReplay, readLocalCopy, removeAckedFromCopy } from '@/lib/exam-room/local-copy.mjs';
import { ExamImage } from '@/components/exam-room/exam-image';
import { lazyLegacyRoom } from '@/components/exam-room/lazy-legacy-room';
import type { ExamRoomSession } from '@/components/exam-room/types';
import type { ProgrammeAskItem } from './programme-form-room';
import { createProgrammeLocalCopyStore, safeLocalStorage, type ProgrammeDraftStore, type ProgrammeLocalCopyStore } from './programme-form-room-store';
import { attemptOutcome, dropAttemptCopies, forgetSubmit, readNotedAttempt, readSubmitMark, rememberSubmit, type AttemptOutcome, type SubmitMark } from './programme-submit-mark';
import previousSubmit from './programme-previous-submit.module.css';

// FR-001/UIBASE-0056 FR-003: the room, its tokens and its fonts load only when
// the flag is on, so the flag-off page loads the same assets as before.
const ProgrammeFormRoom = lazyLegacyRoom(() => import('./programme-form-room').then((module) => module.ProgrammeFormRoom));
import { availableQuestionLanguages, displayOptionLanguage, displayQuestion, groupProgrammeQuestions, programmeRoomSections } from '@/lib/listening-programme-learning.mjs';
import { confirmProgrammeOncePlayback, startProgrammeOncePlayback } from '@/lib/listening-programme-once-playback.mjs';
import { createProgrammeReplayController } from '@/lib/listening-programme-replay.mjs';
import type { ListeningGuidedStateWire, ListeningProgrammePlayerWire } from '@/lib/listening-programmes-api';
import { pageErrorMessage } from '@/lib/learner-error-message.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { EXAM_TEXT_INPUT_PROPS } from '@/lib/exam-text-input';

interface Question { supplement?: components['schemas']['SourceSupplementalQuestion']; q_num: number; source_item_id: string; prompt: string; response_type: string; options: Record<string, string>; visual_url?: string; visual_accessibility?: string; editorial_translation?: unknown; source_block_id?: string; source_display_number?: string; selection_count?: number; fields?: ListeningSourceResponseFieldWire[] }
type SourceAudio = ApiGetJson<'/api/listening/source-collections/80-days/days/{day_number}/audio'>;
interface FormData { questionClips?: SourceAudio['question_clips']; audioVariants?: SourceAudio['variants']; audioLoadError?: boolean; title: string; programmeId: string; lessonId: string; replayPolicy: string; audioUrl: string; questions: Question[]; guidanceAvailable: boolean; sourceDay?: number; sourceBlocks: ListeningSourceBlockWire[]; audioGranularity?: string }
type FeedbackItem = NonNullable<ListeningGuidedStateWire['items']>[number];
// PROGRAMME-FORM-ROOM-TAB-SUBMIT-1: why the server takes nothing more for this attempt.
type ClosedReason = 'submitted' | 'expired' | 'abandoned';
const CLOSED_COPY: Record<ClosedReason, string> = {
  submitted: 'Bài này đã được nộp ở một thẻ khác.',
  expired: 'Lượt làm chỉ mở trong 24 giờ kể từ lúc bắt đầu nên không lưu hay nộp được nữa. Bạn chép lại câu cần giữ trước khi rời trang; mở lại bài sẽ là lượt mới.',
  abandoned: 'Lượt làm này đã đóng nên không nộp được nữa. Bạn chép lại câu cần giữ trước khi rời trang; mở lại bài sẽ là lượt khác.',
};
type LoadState = { status: 'loading' } | { status: 'error'; message: string; canRetry: boolean } | { status: 'submitted'; mark: SubmitMark } | { status: 'unchecked' } | { status: 'ready'; form: FormData; attemptId: string };
interface FormScope { active: boolean; controller: AbortController }
function row(value: unknown): Record<string, unknown> { return value && typeof value === 'object' ? value as Record<string, unknown> : {}; }
const LOAD_FAILED = 'Không tải được bài nghe.';
// Asking again gets the same answer: signed out, no access, gone, or the programme is being switched over (409).
const NO_RETRY_STATUSES = new Set([400, 401, 403, 404, 409, 410, 422]);
// After "Thử lại" the pressed button is gone, so the screen that replaces it takes the focus,
// unless the learner has already moved on to something else.
function takeFocus(element: HTMLElement | null) {
  const holder = document.activeElement;
  if (element && (!holder || holder === document.body)) element.focus({ preventScroll: true });
}
function questionLabel(question: Question | undefined) { return question?.source_display_number || String(question?.q_num || ''); }
// FR-009: compare the account-bound copy with what the server holds now. Answers whose
// base still matches are re-sent; acked ones leave the copy; unsure ones are asked about.
function replayFromCopy(storage: Storage | null, ownerKey: string, attemptId: string, server: Record<number, string>) {
  const copyScope = { surface: LISTENING_PRACTICE_SURFACE, ownerKey, attemptKey: attemptId };
  const plan = planLocalCopyReplay(readLocalCopy(storage, copyScope), { open: true, answers: Object.fromEntries(Object.entries(server).map(([q, value]) => [q, { value }])) });
  removeAckedFromCopy(storage, { ...copyScope, entries: plan.drop });
  const resend: Record<number, string> = Object.fromEntries(plan.resend.flatMap(({ q, value }) => (typeof value === 'string' ? [[Number(q), value]] : [])));
  const ask = new Map<number, { local: string; saved: string }>();
  for (const item of plan.ask) if (typeof item.local === 'string') ask.set(Number(item.q), { local: item.local, saved: typeof item.server === 'string' ? item.server : '' });
  return { resend, ask };
}
// One question can hold two on-device answers (the room copy and the old page's draft):
// each is its own line, always against what is saved, or about to be, right now.
function mergeAsk(items: ProgrammeAskItem[], savedNow: (qNum: number) => string): ProgrammeAskItem[] {
  const merged = new Map(items.map((item) => [`${item.qNum}:${item.local}`, { ...item, saved: savedNow(item.qNum) }]));
  return [...merged.values()].filter((item) => item.local !== item.saved);
}
function feedbackResponseFields(question: Question, item: FeedbackItem | undefined): ListeningSourceResponseFieldWire[] | undefined {
  if (question.response_type !== 'multi_gap_completion') return undefined;
  if (!item || item.q_num !== question.q_num || !question.source_item_id || item.source_item_id !== question.source_item_id) return [];
  return item.fields?.length ? item.fields : question.fields || [];
}

interface SupplementScope { supplements?: components['schemas']['SourceSupplementalQuestion'][]; sourceBlocks?: ListeningSourceBlockWire[]; manifest?: string }
export function ProgrammeFormRunner({ testId, active = true, embedded = false, supplements, sourceBlocks, manifest }: { testId: string; active?: boolean; embedded?: boolean } & SupplementScope) {
  const { status, user } = useAuth();
  // Item 963: "Kiểm tra lại" and "Làm lượt mới" open the form from the start again.
  const [round, setRound] = useState(0);
  // The view starts its write right and its re-send schedule from the flag, so it
  // mounts only when the flag is known.
  const roomOn = useExamRoomFlag(LISTENING_PRACTICE_SURFACE);
  // "Thử lại" mounts the view again: its abort signal ended with the failed load.
  const [tries, setTries] = useState(0);
  if (roomOn === null) return <ProgrammeFormLoading embedded={embedded} />;
  return <ProgrammeFormView roomOn={roomOn} key={JSON.stringify([status, user?.id ?? null, testId, round, tries])} reopened={round > 0} onReopen={() => setRound((value) => value + 1)} testId={testId} status={status} userId={user?.id ?? null} active={active} embedded={embedded} supplements={supplements} sourceBlocks={sourceBlocks} manifest={manifest} retried={tries > 0} onRetry={() => setTries((count) => count + 1)} />;
}

function ProgrammeFormLoading({ embedded, retried = false }: { embedded: boolean; retried?: boolean }) {
  const Container = embedded ? 'section' : 'main';
  return <Container {...(retried ? { tabIndex: -1, ref: takeFocus } : {})} className="programme-runner programme-state shell" role="status">Đang chuẩn bị bài nghe…</Container>;
}

function ProgrammeFormView({ roomOn, testId, status, userId, active, embedded, supplements, sourceBlocks, manifest, reopened, onReopen, retried, onRetry }: { roomOn: boolean; reopened: boolean; onReopen(): void; retried: boolean; onRetry: () => void; testId: string; status: AuthStatus; userId: string | null; active: boolean; embedded: boolean } & SupplementScope) {
  const params = useSearchParams();
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [feedback, setFeedback] = useState<Record<number, FeedbackItem>>({});
  const [revealStatus, setRevealStatus] = useState<Record<number, 'revealing' | 'error' | 'unavailable'>>({});
  const [mode, setMode] = useState<'continuous' | 'guided'>('continuous');
  const [language, setLanguage] = useState<'vi' | 'en'>('vi');
  const [currentGroup, setCurrentGroup] = useState(0);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [submitting, setSubmitting] = useState(false);
  // Every answer is saved but the submit did not go through (standard frame only):
  // the footer says that instead of "Có câu chưa lưu được".
  const [submitFailed, setSubmitFailed] = useState(false);
  // LIS-PROGRAMME-SUBMIT-RECONCILE-1: the attempt whose refused submit could not be
  // read back. Keyed by attempt so another form or account never shows it.
  const [submitUncertainFor, setSubmitUncertainFor] = useState<string | null>(null);
  const [submitRecheck, setSubmitRecheck] = useState<'idle' | 'checking' | 'failed'>('idle');
  // The attempt closed on the server: nothing is sent any more, the answers stay readable.
  const [submitClosedFor, setSubmitClosedFor] = useState<{ attemptId: string; reason: ClosedReason } | null>(null);
  // Same fact for the handlers and the queue, at once and without waiting for a render.
  const closedRef = useRef(false);
  // The attempt whose submit is held (unknown outcome or closed): the room box closes quietly.
  const submitHeldRef = useRef<string | null>(null);
  const pending = useRef<Record<number, number>>({});
  const saveQueue = useRef<ReturnType<typeof createProgrammeAnswerWriteQueue> | null>(null);
  const draftStore = useRef<ProgrammeDraftStore | null>(null);
  // EXAMLISTENP-0069 FR-001: `roomOn` is decided once per page load; off keeps every DOM node, string and request as before.
  // The 80-day lesson page (`embedded`) uses the room too, in the shell's `bare` mode:
  // no second top bar (FR-011); only the active runner holds the box and the lock.
  // Page without the room: the notice sits below the last question, often off screen, and the
  // submit button that had the focus is now disabled. Bring its action into view and focus it.
  const submitNoticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const action = roomOn ? null : submitNoticeRef.current?.querySelector<HTMLElement>('button, a');
    if (!action) return;
    action.scrollIntoView?.({ block: 'center' });
    action.focus({ preventScroll: true });
  }, [roomOn, submitUncertainFor, submitClosedFor]);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [session, setSession] = useState<ExamRoomSession>('active');
  const [ask, setAsk] = useState<ProgrammeAskItem[]>([]);
  // FR-012: false while another tab writes this attempt. In the room it starts false:
  // nothing is sent until the tab guard grants the write right.
  const canWriteRef = useRef(!roomOn);
  // FR-009/FR-012: answers from the local copy waiting to be re-sent once this tab may write.
  const replayRef = useRef<Record<number, string>>({});
  // Per question, what the other kind of page (room or old page) held on this device when the
  // answer sent from here was chosen: an ack may remove only that, never something added later.
  // In the room an entry also means the learner changed the question by hand.
  const olderRef = useRef<Map<number, string | undefined>>(new Map());
  // FR-009: the value the server last acked per question (or read on open).
  const baseRef = useRef<Record<number, string | null>>({});
  // PROGRAMME-STALE-TAB-SUBMIT-1: what the server is known to hold per question, and the
  // questions whose save failed at least once since the page opened.
  const confirmedRef = useRef<Map<number, string>>(new Map());
  const everFailedRef = useRef<Set<number>>(new Set());
  // Answers the server refused for good (422, 409…): only the learner sends them again.
  const refusedRef = useRef<Set<number>>(new Set());
  const saveStatusTracker = useRef(createProgrammeSaveStatusTracker());
  const submitLock = useRef(false);
  // Item 963: pressing "Kiểm tra lại" removed that button, so the screen after it takes the focus.
  const previousHeadingRef = useRef<HTMLHeadingElement>(null);
  // Both "Kiểm tra lại" and "Thử lại" can end here, and either pressed button is gone by then.
  useEffect(() => { if (reopened || retried) takeFocus(previousHeadingRef.current); }, [reopened, retried, state.status]);
  // PROGRAMME-FORM-ONLINE-RESAVE-1: failed answers go again by themselves. The page
  // without the room re-saves only when the network returns; it never says it is retrying.
  const sessionLostRef = useRef(false);
  const [resaveWaiting, setResaveWaiting] = useState(false);
  const resendRef = useRef<(byLearner: boolean) => void>(() => undefined);
  const askedByLearnerRef = useRef(false);
  const settleRefusedRef = useRef<(error: unknown) => Promise<boolean>>(async () => false);
  // One read of the attempt serves every command refused while it runs.
  const refusedReadRef = useRef<ReturnType<typeof readSubmitOutcome> | null>(null);
  const [resave] = useState(() => createProgrammeResaveSchedule({
    delays: roomOn ? PROGRAMME_RESAVE_DELAYS_MS : [],
    run: () => resendRef.current(askedByLearnerRef.current),
    isOnline: () => navigator.onLine !== false,
    onWaiting: setResaveWaiting,
  }));
  const revealPromises = useRef<Map<number, Promise<void>>>(new Map());
  const scopeRef = useRef<FormScope | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioSource = useRef('');
  const [audioVariant, setAudioVariant] = useState('original');
  const [audioRetrying, setAudioRetrying] = useState(false);
  const playbackUrl = state.status === 'ready' ? state.form.audioVariants?.find((variant) => variant.variant_id === audioVariant)?.url || (!state.form.sourceDay || audioVariant === 'original' ? state.form.audioUrl : '') : '';
  const Container = embedded ? 'section' : 'main';
  const mediaGeneration = useRef(0);
  audioSource.current = active ? playbackUrl : '';
  const replayController = useRef<ReturnType<typeof createProgrammeReplayController> | null>(null);
  if (!replayController.current) replayController.current = createProgrammeReplayController(() => audioRef.current);
  const groupHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const focusOnce = useRef(retried && roomOn);
  // The room has a frame of its own and loads late, so there the heading takes the focus.
  const bindGroupHeading = useCallback((element: HTMLHeadingElement | null) => {
    groupHeadingRef.current = element;
    if (!element || !focusOnce.current) return;
    focusOnce.current = false;
    takeFocus(element);
  }, []);
  const stateFocus = retried ? { tabIndex: -1, ref: takeFocus } : {};
  const onceClaimId = useRef('');
  const [onceState, setOnceState] = useState<'ready' | 'starting' | 'playing' | 'paused' | 'unconfirmed' | 'done'>('ready');
  const [onceMessage, setOnceMessage] = useState('');
  const [audioError, setAudioError] = useState('');

  function current(scope: FormScope | null): scope is FormScope {
    return !!scope?.active && scope === scopeRef.current;
  }
  // FR-010: in the exam room a 401 never redirects mid-lesson; the shell asks to sign in again.
  function apiOpts(scope: FormScope) { return roomOn ? { signal: scope.controller.signal, noRedirect: true } : { signal: scope.controller.signal }; }
  // 1126 PR 1: in the legacy page, writes must reject on 401 instead of resolving to null.
  function writeApiOpts(scope: FormScope) { return roomOn ? apiOpts(scope) : { signal: scope.controller.signal, rejectUnauthorized: true }; }
  function noteError(error: unknown) {
    if (Number(row(error).status) !== 401) return;
    sessionLostRef.current = true;
    if (roomOn) setSession('expired');
  }
  function saveFailed(error: unknown, next: 'idle' | 'saving' | 'saved' | 'error') {
    noteError(error);
    if (closedRef.current) return;
    setSaveState(next);
    if (isTransientSaveError(error)) resave.failed();
  }
  function savedState(next: 'idle' | 'saving' | 'saved' | 'error') {
    if (closedRef.current) return;
    if (next === 'saved') { setLastSavedAt(new Date()); resave.stop(); }
    else if (next === 'error') {
      // Nothing to wait for when every answer left was refused for good.
      const left = saveStatusTracker.current.retryable();
      if (!left.length || left.some((qNum) => !refusedRef.current.has(qNum))) resave.progress();
    }
    setSaveState(next);
  }
  const bindAudio = useCallback((element: HTMLAudioElement | null) => {
    const previous = audioRef.current;
    if (previous === element) return;
    mediaGeneration.current += 1;
    if (previous) {
      replayController.current?.dispose();
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    }
    audioRef.current = element;
    if (element && audioSource.current && element.getAttribute('src') !== audioSource.current) element.setAttribute('src', audioSource.current);
  }, []);
  useLayoutEffect(() => {
    const scope: FormScope = { active: status === 'signed-in' && !!userId, controller: new AbortController() };
    scopeRef.current = scope;
    return () => {
      scope.active = false;
      scope.controller.abort();
      Object.values(pending.current).forEach(window.clearTimeout);
      pending.current = {};
      resave.stop();
      saveQueue.current = null;
      draftStore.current = null;
      revealPromises.current.clear();
      bindAudio(null);
    };
  }, [bindAudio, resave, status, userId]);

  useLayoutEffect(() => {
    mediaGeneration.current += 1;
    replayController.current?.dispose();
    const media = audioRef.current;
    if (media) {
      media.pause();
      if (active && playbackUrl) media.setAttribute('src', playbackUrl);
      else media.removeAttribute('src');
      media.load();
    }
    setAudioError('');
  }, [active, playbackUrl]);

  useEffect(() => {
    try {
      const storedMode = localStorage.getItem('av-listening-learning-mode');
      const storedLanguage = localStorage.getItem('av-listening-question-language');
      if (storedMode === 'continuous' || storedMode === 'guided') setMode(storedMode);
      if (storedLanguage === 'vi' || storedLanguage === 'en') setLanguage(storedLanguage);
    } catch { /* Preferences are optional; the form remains usable. */ }
  }, []);

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
    if (status !== 'signed-in' || !userId) return;
    const scope = scopeRef.current;
    if (!current(scope)) return;
    let active = true;
    (async () => {
      const ready = await whenGlobalReady(() => !!window.api?.getWith && !!window.api?.postWith, 'window.api (programme form)');
      if (!active || !current(scope)) return;
      if (!ready) throw new Error('Trang chưa tải xong.');
      // Item 963: a submit was sent and its reply never came. Read that attempt before the
      // create below, which would open an empty one. True: the form must not open now.
      const mark = readSubmitMark(userId, testId);
      const heldBack = async (noted: SubmitMark) => {
        const outcome = await readNotedAttempt(noted.attemptId, apiOpts(scope));
        if (!active || !current(scope)) return true;
        if (outcome === 'unknown') { setState({ status: 'unchecked' }); return true; }
        if (outcome === 'submitted') { dropAttemptCopies(userId, noted.attemptId); setState({ status: 'submitted', mark: noted }); return true; }
        // Still open: the note stays, the submit may reach the server after this read.
        if (outcome === 'closed') forgetSubmit(userId, testId, noted.attemptId);
        return false;
      };
      if (mark && await heldBack(mark)) return;
      const attempt = row(await window.api.postWith<unknown>(`/api/listening/tests/${encodeURIComponent(testId)}/attempts?standalone=true`, {}, undefined, writeApiOpts(scope)));
      if (!active || !current(scope)) return;
      const attemptId = String(attempt.attempt_id || '');
      // Another attempt although the noted one was open: its submit landed in between.
      if (mark && attemptId !== mark.attemptId && readSubmitMark(userId, testId)?.attemptId === mark.attemptId && await heldBack(mark)) return;
      const test = row(await window.api.getWith<ListeningProgrammePlayerWire>(`/api/listening/tests/${encodeURIComponent(testId)}?attempt_id=${encodeURIComponent(attemptId)}`, undefined, apiOpts(scope)));
      if (!active || !current(scope)) return;
      if (test.scoring_policy !== 'report_only') { setState({ status: 'error', message: 'Bài này không mở được ở đây.', canRetry: false }); return; }
      const sections = Array.isArray(test.sections) ? test.sections : [];
      const exercises = sections.flatMap((value) => {
        const section = row(value); return Array.isArray(section.exercises) ? section.exercises : [];
      });
      const exercise = exercises.map(row).find((value) => row(value.payload).variant === 'programme_form_v1');
      const payload = row(exercise?.payload);
      const questions = (Array.isArray(payload.questions) ? payload.questions : []).map((value) => {
        const question = row(value); const options = row(question.options);
        return { q_num: Number(question.q_num), source_item_id: String(question.source_item_id || ''), prompt: String(question.prompt || ''), response_type: String(question.response_type || ''), options: Object.fromEntries(Object.entries(options).map(([key, option]) => [key, String(option)])), visual_url: question.visual_url ? String(question.visual_url) : undefined, visual_accessibility: question.visual_accessibility ? String(question.visual_accessibility) : undefined, editorial_translation: question.editorial_translation, source_block_id: question.source_block_id ? String(question.source_block_id) : undefined, source_display_number: question.source_display_number ? String(question.source_display_number) : undefined, selection_count: Number(question.selection_count) || undefined, fields: Array.isArray(question.fields) ? question.fields.map((value) => { const field = row(value); return { field_id: String(field.field_id || ''), prompt: String(field.prompt || ''), word_limit: Number(field.word_limit) || null }; }) : [] };
      }).filter((question) => question.q_num > 0);
      const restored: Record<number, string> = {};
      for (const value of (Array.isArray(attempt.answers) ? attempt.answers : [])) { const answer = row(value); restored[Number(answer.q_num)] = String(answer.user_answer || ''); }
      let guided: ListeningGuidedStateWire | null = null;
      try {
        guided = await window.api.getWith<ListeningGuidedStateWire>(`/api/listening/tests/attempts/${encodeURIComponent(attemptId)}/guided-state`, undefined, apiOpts(scope));
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        // A mixed-version deployment or temporary endpoint outage must not
        // make the existing answer-and-submit programme flow unusable.
      }
      const revealed = Object.fromEntries((guided?.items || []).map((item) => [item.q_num, item]));
      if (!active || !current(scope)) return;
      saveStatusTracker.current.reset();
      setSaveState('idle');
      setSubmitFailed(false);
      let store: ProgrammeDraftStore;
      let recovered: Record<number, string>;
      if (roomOn) {
        // FR-009: account-bound copy; a legacy or base-less answer is asked about, never sent on its own.
        const storage = safeLocalStorage();
        clearForeignLocalCopies(storage, userId);
        baseRef.current = { ...restored };
        const migrated = migrateLegacyProgrammeDraft(storage, { attemptId, ownerKey: userId, ownedByCurrentUser: true, serverAnswers: restored });
        const plan = replayFromCopy(storage, userId, attemptId, restored);
        recovered = plan.resend;
        // FR-012: not sent yet; the write-right grant re-reads the server and sends what still applies.
        replayRef.current = { ...recovered };
        olderRef.current = new Map();
        const labelled = (qNum: number, local: string): ProgrammeAskItem => ({ qNum, label: questionLabel(questions.find((question) => question.q_num === qNum)) || String(qNum), local, saved: '' });
        const savedNow = (qNum: number) => recovered[qNum] ?? restored[qNum] ?? '';
        // Two on-device answers: the room copy goes out as usual, the other one is asked about.
        // A legacy answer that is already what stays saved needs no question.
        for (const item of migrated.conflict) if (item.local === savedNow(item.qNum)) retireLegacyAnswer(storage, attemptId, item.qNum, item.local);
        setAsk(mergeAsk([
          ...[...migrated.ask, ...migrated.conflict].map((item) => labelled(item.qNum, item.local)),
          ...[...plan.ask].map(([qNum, item]) => labelled(qNum, item.local)),
        ], savedNow));
        store = createProgrammeLocalCopyStore(storage, { ownerKey: userId, attemptId, baseFor: (qNum) => (qNum in baseRef.current ? baseRef.current[qNum] : null) });
      } else {
        store = createProgrammeAnswerDraftStore(localStorage, attemptId);
        // After the room was switched off its unsent answers still wait in the room copy:
        // bring back those whose base the server still holds; anything typed here wins.
        recovered = { ...replayFromCopy(safeLocalStorage(), userId, attemptId, restored).resend, ...store.load() };
        olderRef.current = new Map(Object.entries(createProgrammeLocalCopyStore(safeLocalStorage(), { ownerKey: userId, attemptId, baseFor: () => null }).load()).map(([qNum, value]) => [Number(qNum), value]));
      }
      const confirmed = new Map(Object.entries(restored).map(([qNum, value]) => [Number(qNum), value]));
      const everFailed = new Set<number>();
      confirmedRef.current = confirmed;
      everFailedRef.current = everFailed;
      const refused = new Set<number>();
      refusedRef.current = refused;
      const queue = createProgrammeAnswerWriteQueue(async (qNum, value) => {
        if (!current(scope) || closedRef.current) throw new DOMException('Programme scope ended', 'AbortError');
        // Here, not when queued: an earlier write of this question may confirm in between.
        confirmed.delete(qNum);
        refused.delete(qNum);
        try {
          await window.api.patchWith(`/api/listening/tests/attempts/${attemptId}/answers`, { q_num: qNum, user_answer: value }, undefined, writeApiOpts(scope));
        } catch (error) {
          everFailed.add(qNum);
          // 401 refuses the session, not the answer.
          if (!isTransientSaveError(error) && row(error).status !== 401) refused.add(qNum);
          throw error;
        }
        confirmed.set(qNum, value);
        if (roomOn) {
          baseRef.current[qNum] = value;
          // The learner answered it again and the server has it: the question is settled.
          // A replay of the room copy on opening does not settle it.
          if (olderRef.current.has(qNum)) {
            retireLegacyAnswer(safeLocalStorage(), attemptId, qNum, olderRef.current.get(qNum));
            if (current(scope)) setAsk((items) => items.filter((item) => item.qNum !== qNum));
          }
        } else {
          const older = olderRef.current.get(qNum);
          if (older !== undefined) removeAckedFromCopy(safeLocalStorage(), { surface: LISTENING_PRACTICE_SURFACE, ownerKey: userId, attemptKey: attemptId, entries: [{ q: qNum, value: older }] });
          // What a room tab added since stays, and is now based on the answer just saved.
          createProgrammeLocalCopyStore(safeLocalStorage(), { ownerKey: userId, attemptId, baseFor: () => null }).clearIfCurrent(qNum, value);
        }
        if (current(scope)) store.clearIfCurrent(qNum, value);
      });
      draftStore.current = store;
      saveQueue.current = queue;
      setAnswers({ ...restored, ...recovered });
      setFeedback(revealed);
      setRevealStatus({});
      setCurrentGroup(0);
      for (const [rawQNum, value] of Object.entries(roomOn ? {} : recovered)) {
        const qNum = Number(rawQNum);
        const operation = saveStatusTracker.current.begin(qNum);
        setSaveState(operation.status);
        void queue.enqueue(qNum, value).then(() => {
          if (active && current(scope)) savedState(saveStatusTracker.current.succeed(operation.token));
        }).catch((error: unknown) => {
          if (!active || !current(scope)) return;
          saveFailed(error, saveStatusTracker.current.fail(operation.token));
          void settleRefusedRef.current(error);
        });
      }
      onceClaimId.current = crypto.randomUUID();
      setOnceMessage('');
      const replayPolicy = String(test.replay_policy || 'allowed');
      let audioVariants: SourceAudio['variants'] | undefined;
      let questionClips: SourceAudio['question_clips'] | undefined;
      let audioLoadError = false;
      const sourceDay = test.programme_id === 'ielts-80-days-listening' ? Number(test.source_day) || undefined : undefined;
      if (sourceDay) {
        try {
          const response = await window.api.getWith<SourceAudio>(`/api/listening/source-collections/80-days/days/${sourceDay}/audio`, undefined, apiOpts(scope));
          if (response.day !== sourceDay || !Array.isArray(response.variants)) throw new Error('Audio không khớp buổi học.');
          audioVariants = response.variants;
          questionClips = response.question_clips;
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') throw error;
          audioLoadError = true;
        }
      }
      if (!active || !current(scope)) return;
      setAudioVariant(audioVariants?.some((variant) => variant.variant_id === 'original') || test.audio_url ? 'original' : 'kokoro-v1');
      const audioUrl = String(test.audio_url || '');
      setOnceState(attempt.playback_started_at || (replayPolicy === 'once' && !audioUrl) ? 'done' : 'ready');
      setState({ status: 'ready', attemptId, form: { title: String(test.title || 'Bài luyện nghe'), programmeId: String(test.programme_id || ''), lessonId: String(test.listening_lesson_id || ''), replayPolicy, audioUrl, audioVariants, questionClips, audioLoadError, questions, guidanceAvailable: guided !== null, sourceDay, sourceBlocks: Array.isArray(test.source_blocks) ? test.source_blocks as ListeningSourceBlockWire[] : [], audioGranularity: test.audio_granularity ? String(test.audio_granularity) : undefined } });
    })().catch((error: unknown) => {
      if (!active || !current(scope)) return;
      noteError(error);
      const status = Number(row(error).status);
      const message = status === 401
        ? 'Phiên đăng nhập đã hết hạn. Đăng nhập lại để mở bài.'
        : pageErrorMessage(error, LOAD_FAILED) ?? LOAD_FAILED;
      setState({ status: 'error', message, canRetry: !NO_RETRY_STATUSES.has(status) });
    });
    return () => { active = false; scope.controller.abort(); Object.values(pending.current).forEach(window.clearTimeout); pending.current = {}; resave.stop(); saveQueue.current = null; draftStore.current = null; submitLock.current = false; closedRef.current = false; refusedReadRef.current = null; replayController.current?.dispose(); revealPromises.current.clear(); };
  }, [resave, status, testId, userId]);

  const answeredCount = useMemo(() => Object.values(answers).filter((value) => value.trim()).length, [answers]);
  const practiceQuestions = useMemo(() => {
    if (state.status !== 'ready') return [];
    const all: Question[] = [...state.form.questions, ...(supplements || []).map((question, index) => ({ q_num: -index - 1, source_item_id: question.item_id, source_display_number: question.source_display_number, source_block_id: question.block_id, prompt: question.prompt, response_type: question.response_type, options: {}, supplement: question }))];
    const order = (sourceBlocks || state.form.sourceBlocks).flatMap((block) => block.item_ids || []);
    if (supplements?.length) all.sort((a, b) => order.indexOf(a.source_item_id) - order.indexOf(b.source_item_id));
    return all;
  }, [state, supplements, sourceBlocks]);
  const groups = useMemo(() => state.status === 'ready' ? groupProgrammeQuestions(practiceQuestions) as Array<{ key: string; sourceBlockId?: string | null; questions: Question[] }> : [], [state, practiceQuestions]);
  const languages = useMemo(() => state.status === 'ready' ? availableQuestionLanguages(state.form.questions) as string[] : [], [state]);
  const bilingualWritten = state.status === 'ready' && languages.length > 0 && state.form.questions.some((question) => ['short_answer', 'written', 'open_rubric'].includes(question.response_type));
  const activeLanguage = languages.includes(language) ? language : 'vi';
  const selectedGroup = Math.min(currentGroup, Math.max(groups.length - 1, 0));
  const visibleQuestions = state.status === 'ready' ? (mode === 'guided' ? groups[selectedGroup]?.questions || [] : practiceQuestions) : [];
  const visibleGroups = mode === 'guided' ? groups.slice(selectedGroup, selectedGroup + 1) : groups;
  function chooseMode(value: 'continuous' | 'guided') {
    setMode(value);
    try { localStorage.setItem('av-listening-learning-mode', value); } catch { /* Keep current choice in memory. */ }
  }
  function chooseLanguage(value: 'vi' | 'en') {
    setLanguage(value);
    try { localStorage.setItem('av-listening-question-language', value); } catch { /* Keep current choice in memory. */ }
  }
  function moveToGroup(index: number) {
    const scope = scopeRef.current;
    if (!current(scope)) return;
    setCurrentGroup(index);
    window.requestAnimationFrame(() => { if (current(scope)) groupHeadingRef.current?.focus(); });
  }
  async function save(qNum: number, value: string) {
    const scope = scopeRef.current;
    const queue = saveQueue.current;
    if (state.status !== 'ready' || !queue || !current(scope) || !canWriteRef.current || closedRef.current) return;
    const tracker = saveStatusTracker.current;
    const operation = tracker.begin(qNum);
    setSaveState(operation.status);
    try { await queue.enqueue(qNum, value); if (current(scope)) savedState(tracker.succeed(operation.token)); }
    catch (error) {
      if (!current(scope)) return;
      saveFailed(error, tracker.fail(operation.token));
      await settleRefused(error);
    }
  }
  // Leaving a text box saves at once what is still in its typing delay, and nothing the
  // server already holds or is being sent: a needless save locks the submit button under
  // the very press that left the box.
  function leaveField(qNum: number, value: string) {
    if (pending.current[qNum]) window.clearTimeout(pending.current[qNum]);
    delete pending.current[qNum];
    const sending = saveQueue.current?.latest(qNum);
    const confirmed = confirmedRef.current.get(qNum) ?? (everFailedRef.current.has(qNum) ? undefined : '');
    if ((sending ?? confirmed) !== value) { void save(qNum, value); return; }
    // Typed and changed back: the copy on this device has nothing left to send either.
    if (sending === undefined) draftStore.current?.clearIfCurrent(qNum, value);
  }
  // What a submit, or a re-save after a refused one, has to send. The room holds the write
  // lock and keeps sending every touched answer.
  function unsavedEntries(questions: Question[]) {
    return roomOn ? programmeAnswerFlushEntries(questions, answers) : programmeUnconfirmedEntries(questions, answers, confirmedRef.current, everFailedRef.current);
  }
  // Re-save what failed, once per question: an answer already in flight or still in its
  // typing delay sends itself. Nothing goes while submitting, after submitting, without
  // the write right or once signed out.
  function resendFailed(byLearner: boolean) {
    if (state.status !== 'ready' || !current(scopeRef.current) || !canWriteRef.current || submitLock.current || sessionLostRef.current) return;
    const tracker = saveStatusTracker.current;
    const touched = unsavedEntries(state.form.questions);
    tracker.splitFlushFailure(touched.filter(({ qNum, value }) => !roomOn || baseRef.current[qNum] !== value).map(({ qNum }) => qNum));
    const failed = new Set(tracker.retryable().filter((qNum) => !pending.current[qNum] && (byLearner || !refusedRef.current.has(qNum))));
    for (const { qNum, value } of touched) if (failed.has(qNum)) void save(qNum, value);
    if (!failed.size && saveState === 'error' && tracker.status() === 'saved') savedState('saved');
  }
  resendRef.current = resendFailed;
  useEffect(() => {
    const onOnline = () => resave.runNow();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [resave]);
  function update(qNum: number, value: string, immediate = false) {
    const scope = scopeRef.current;
    if (submitLock.current || !current(scope) || !canWriteRef.current) return;
    setSubmitFailed(false);
    draftStore.current?.remember(qNum, value);
    const storage = safeLocalStorage();
    const attemptId = state.status === 'ready' ? state.attemptId : '';
    olderRef.current.set(qNum, roomOn
      ? (storage ? createProgrammeAnswerDraftStore(storage, attemptId).load()[qNum] : undefined)
      : createProgrammeLocalCopyStore(storage, { ownerKey: userId || '', attemptId, baseFor: () => null }).load()[qNum]);
    if (roomOn) {
      // The old page's answer lets go only once the room copy reads back with the newer one;
      // if this device refuses the write, it goes when the server confirms instead.
      if (draftStore.current?.load()[qNum] === value) retireLegacyAnswer(storage, attemptId, qNum, olderRef.current.get(qNum));
      setAsk((items) => mergeAsk(items, (asked) => (asked === qNum ? value : items.find((item) => item.qNum === asked)?.saved ?? '')));
    }
    setAnswers((current) => ({ ...current, [qNum]: value }));
    if (pending.current[qNum]) window.clearTimeout(pending.current[qNum]);
    delete pending.current[qNum];
    if (immediate) void save(qNum, value);
    else pending.current[qNum] = window.setTimeout(() => { if (!current(scope)) return; delete pending.current[qNum]; void save(qNum, value); }, 650);
  }
  function toggleMultiple(question: Question, key: string) {
    const selected = new Set((answers[question.q_num] || '').split(',').map((value) => value.trim()).filter(Boolean));
    if (selected.has(key)) selected.delete(key); else if (!question.selection_count || selected.size < question.selection_count) selected.add(key);
    update(question.q_num, [...selected].sort().join(', '), true);
  }
  async function reveal(qNum: number) {
    const scope = scopeRef.current;
    const queue = saveQueue.current;
    if (state.status !== 'ready' || !state.form.guidanceAvailable || !queue || submitLock.current
        || feedback[qNum] || revealPromises.current.has(qNum)
        || !answers[qNum]?.trim() || !current(scope) || !canWriteRef.current) return;
    const value = answers[qNum];
    if (pending.current[qNum]) window.clearTimeout(pending.current[qNum]);
    delete pending.current[qNum];
    setRevealStatus((current) => ({ ...current, [qNum]: 'revealing' }));
    const operation = (async () => {
      // A failed or ambiguous PATCH never leads to a protected-key response.
      await queue.flush([{ qNum, value }]);
      if (!current(scope)) return;
      const result = await window.api.postWith<ListeningGuidedStateWire>(
        `/api/listening/tests/attempts/${encodeURIComponent(state.attemptId)}/questions/${qNum}/reveal`, {}, undefined, writeApiOpts(scope),
      );
      if (!current(scope)) return;
      const item = (result.items || []).find((candidate) => candidate.q_num === qNum);
      if (!item) throw new Error('Không xác minh được phần đối chiếu.');
      setFeedback((current) => ({ ...current, [qNum]: item }));
      setRevealStatus((current) => { const next = { ...current }; delete next[qNum]; return next; });
    })();
    revealPromises.current.set(qNum, operation);
    try { await operation; }
    catch (error: unknown) {
      if (!current(scope)) return;
      noteError(error);
      if (await settleRefused(error)) {
        if (current(scope)) setRevealStatus((current) => { const next = { ...current }; delete next[qNum]; return next; });
        return;
      }
      if (!current(scope)) return;
      const statusCode = row(error).status;
      setRevealStatus((current) => ({ ...current, [qNum]: [403, 404, 409, 422].includes(Number(statusCode)) ? 'unavailable' : 'error' }));
    }
    finally { if (revealPromises.current.get(qNum) === operation) revealPromises.current.delete(qNum); }
  }
  // LIS-PROGRAMME-SUBMIT-RECONCILE-1: one read of this attempt (never the create POST).
  // Only a reply for this exact attempt counts: submitted, in_progress (open) or abandoned
  // (closed). A reply without the id or a known status confirms nothing ('unknown').
  async function readSubmitOutcome(scope: FormScope): Promise<AttemptOutcome | 'stale'> {
    if (state.status !== 'ready') return 'stale';
    let attempt: Record<string, unknown>;
    try {
      // A read that never answers must not hold the submit or the check for good.
      attempt = row(await withDeadline(window.api.getWith<unknown>(`/api/listening/tests/attempts/${encodeURIComponent(state.attemptId)}`, undefined, apiOpts(scope))));
    } catch {
      return current(scope) ? 'unknown' : 'stale';
    }
    if (!current(scope)) return 'stale';
    const outcome = attemptOutcome(attempt, state.attemptId);
    // The result opens next, or there is nothing left to submit: item 963's note is done with.
    if (outcome === 'submitted' || outcome === 'closed') forgetSubmit(userId || '', testId, state.attemptId);
    return outcome;
  }
  // Nothing more is sent for this attempt, whatever the room or a timer asks next.
  function closeAttempt(reason: ClosedReason) {
    if (state.status !== 'ready' || closedRef.current) return;
    closedRef.current = true;
    submitLock.current = true;
    submitHeldRef.current = state.attemptId;
    Object.values(pending.current).forEach(window.clearTimeout);
    pending.current = {};
    replayRef.current = {};
    resave.stop();
    setAsk([]);
    setSaveState('idle');
    setSubmitting(false);
    setSubmitFailed(false);
    setSubmitUncertainFor(null);
    setSubmitRecheck('idle');
    setSubmitClosedFor({ attemptId: state.attemptId, reason });
  }
  // The one answer to a refused command (save, the save inside a submit, the one before a
  // check). 410: past its 24 hours, which the read below would still call in_progress.
  // 409 or 422: read the attempt once. True when the attempt is closed; an open one, or one
  // that cannot be read, leaves the failure to the caller.
  async function settleRefused(error: unknown): Promise<boolean> {
    if (closedRef.current) return true;
    const scope = scopeRef.current;
    if (state.status !== 'ready' || !current(scope)) return false;
    const code = Number(row(error).status);
    if (code === 410) { closeAttempt('expired'); return true; }
    if (code !== 409 && code !== 422) return false;
    const read = refusedReadRef.current ?? readSubmitOutcome(scope);
    refusedReadRef.current = read;
    const outcome = await read;
    if (refusedReadRef.current === read) refusedReadRef.current = null;
    if (!current(scope)) return false;
    if (outcome === 'submitted') closeAttempt('submitted');
    else if (outcome === 'closed') closeAttempt('abandoned');
    return closedRef.current;
  }
  settleRefusedRef.current = settleRefused;
  function openSubmittedResult() {
    if (state.status !== 'ready') return;
    draftStore.current?.clear();
    // In the room this store is the exam-room device copy: clear() drops it too.
    window.location.assign(listeningProgrammeResultHref(state.form.programmeId, state.attemptId, params || undefined));
  }
  async function recheckSubmit() {
    const scope = scopeRef.current;
    if (state.status !== 'ready' || submitUncertainFor !== state.attemptId || submitRecheck === 'checking' || !current(scope)) return;
    setSubmitRecheck('checking');
    const outcome = await readSubmitOutcome(scope);
    if (outcome === 'stale' || closedRef.current) return;
    if (outcome === 'submitted') { openSubmittedResult(); return; }
    if (outcome === 'unknown') { setSubmitRecheck('failed'); return; }
    if (outcome === 'closed') { closeAttempt('abandoned'); return; }
    // Still open on the server: the earlier submit did not land, so it may be sent again.
    submitHeldRef.current = null;
    setSubmitUncertainFor(null);
    setSubmitRecheck('idle');
    if (!roomOn) setSubmitFailed(true);
    submitLock.current = false;
    setSubmitting(false);
  }
  async function submit(): Promise<boolean> {
    const scope = scopeRef.current;
    const queue = saveQueue.current;
    if (state.status !== 'ready' || submitLock.current || !queue
        || revealPromises.current.size || !current(scope) || !canWriteRef.current) return false;
    submitLock.current = true;
    setSubmitting(true);
    setSubmitFailed(false);
    const tracker = saveStatusTracker.current;
    const operation = tracker.beginFlush();
    setSaveState(operation.status);
    let flushed = false;
    try {
      Object.values(pending.current).forEach(window.clearTimeout);
      pending.current = {};
      await queue.flush(unsavedEntries(state.form.questions));
      if (!current(scope)) return false;
      savedState(tracker.finishFlush(operation.token));
      flushed = true;
      rememberSubmit(userId || '', testId, { attemptId: state.attemptId, programmeId: state.form.programmeId });
      await window.api.postWith(`/api/listening/tests/attempts/${state.attemptId}/submit`, {}, undefined, writeApiOpts(scope));
      if (!current(scope)) return false;
      forgetSubmit(userId || '', testId, state.attemptId);
      draftStore.current?.clear();
      window.location.assign(listeningProgrammeResultHref(state.form.programmeId, state.attemptId, params || undefined));
      return true;
    } catch (error) {
      if (!current(scope)) return false;
      const code = Number(row(error).status);
      if (closedRef.current || code === 410 || !flushed) {
        const settled = await settleRefused(error);
        if (!current(scope)) return false;
        if (settled) { tracker.fail(operation.token); return false; }
      }
      if (flushed) {
        // LIS-PROGRAMME-SUBMIT-RECONCILE-1: the POST may have landed while its reply was
        // lost. Read the attempt back exactly once before calling the submit a failure.
        const outcome = await readSubmitOutcome(scope);
        if (outcome === 'stale') return false;
        if (outcome === 'submitted') {
          // Refused outright: another tab submitted it. Otherwise only the reply was lost.
          if (code !== 409 && code !== 422) { openSubmittedResult(); return true; }
          tracker.fail(operation.token);
          closeAttempt('submitted');
          return false;
        }
        if (outcome === 'unknown') {
          // Keep the lock and the local draft: a second POST would only meet "already
          // submitted", and reloading the page opens a new attempt. The learner checks
          // this same attempt again instead (recheckSubmit).
          noteError(error);
          tracker.fail(operation.token);
          setSubmitRecheck('idle');
          submitHeldRef.current = state.attemptId;
          setSubmitUncertainFor(state.attemptId);
          return false;
        }
        if (outcome === 'closed') {
          // The attempt was closed on the server: another submit can only be refused.
          noteError(error);
          tracker.fail(operation.token);
          closeAttempt('abandoned');
          return false;
        }
      }
      noteError(error);
      tracker.fail(operation.token);
      // In the exam room a refused submit after a good flush is not a save failure:
      // the box stays open with its own error (FR-004).
      if (!flushed) { setSaveState('error'); if (isTransientSaveError(error)) resave.failed(); }
      else if (!roomOn) setSubmitFailed(true);
      submitLock.current = false;
      setSubmitting(false);
      return false;
    }
  }
  // FR-012: on every grant of the write lock (the first one after opening too) read
  // the attempt's answers again before this tab may write: another tab may have saved
  // and closed after the page's own load. A plain read of the attempt, so the page
  // still admits exactly once (FR-001).
  async function reloadAnswers() {
    const scope = scopeRef.current;
    if (state.status !== 'ready' || !current(scope)) return;
    const attempt = row(await window.api.getWith<unknown>(`/api/listening/tests/attempts/${encodeURIComponent(state.attemptId)}`, undefined, apiOpts(scope)));
    if (!current(scope) || String(attempt.attempt_id || '') !== state.attemptId) return;
    // Closed while this tab was away: what is on the screen stays there to read and copy,
    // and neither it nor the copy on this device is offered for sending.
    if (attempt.status === 'submitted' || attempt.status === 'abandoned') { closeAttempt(attempt.status); return; }
    if (closedRef.current) return;
    const restored: Record<number, string> = {};
    for (const value of (Array.isArray(attempt.answers) ? attempt.answers : [])) { const answer = row(value); restored[Number(answer.q_num)] = String(answer.user_answer || ''); }
    baseRef.current = { ...restored };
    confirmedRef.current.clear();
    for (const [qNum, value] of Object.entries(restored)) confirmedRef.current.set(Number(qNum), value);
    // FR-009/FR-012: the tab that handed over may have kept answers only in the local copy.
    const plan = replayFromCopy(safeLocalStorage(), userId || '', state.attemptId, restored);
    replayRef.current = { ...plan.resend };
    setAnswers((answersNow) => ({ ...answersNow, ...restored, ...plan.resend }));
    const questions = state.form.questions;
    setAsk((items) => mergeAsk([
      ...items,
      ...[...plan.ask].map(([qNum, item]) => ({ qNum, label: questionLabel(questions.find((question) => question.q_num === qNum)) || String(qNum), ...item })),
    ], (qNum) => plan.resend[qNum] ?? restored[qNum] ?? ''));
  }
  // FR-012: send the waiting copy answers only once this tab holds the write right.
  function onWriteRight(canWrite: boolean) {
    canWriteRef.current = canWrite;
    if (!canWrite) return;
    const waiting = replayRef.current;
    replayRef.current = {};
    for (const [qNum, value] of Object.entries(waiting)) void save(Number(qNum), value);
  }
  async function controlOnce() {
    const scope = scopeRef.current;
    const element = audioRef.current;
    const generation = mediaGeneration.current;
    const mediaCurrent = () => current(scope) && audioRef.current === element && generation === mediaGeneration.current;
    if (state.status !== 'ready' || ['starting', 'done'].includes(onceState) || !element || !current(scope) || !canWriteRef.current) return;
    // Activity may restore the same node while an earlier claim is settling.
    const scopedAudio = { play: () => element.play(), pause: () => { if (mediaCurrent()) element.pause(); } };
    const acknowledgeOncePlayback = async () => {
      if (!mediaCurrent()) return false;
      const result = row(await window.api.postWith<unknown>(`/api/listening/tests/attempts/${state.attemptId}/playback-started`, { playback_claim_id: onceClaimId.current }, undefined, apiOpts(scope)));
      return mediaCurrent() && result.accepted === true;
    };
    if (onceState === 'playing') {
      element.pause();
      setOnceState('paused');
      return;
    }
    if (onceState === 'unconfirmed') {
      const result = await confirmProgrammeOncePlayback(scopedAudio, acknowledgeOncePlayback);
      if (!mediaCurrent()) return;
      setOnceState(result.state);
      setOnceMessage(result.message);
      return;
    }
    if (onceState === 'paused') {
      try {
        await element.play();
        if (!mediaCurrent()) return;
        setOnceMessage('');
        setOnceState('playing');
      } catch {
        if (!mediaCurrent()) return;
        setOnceMessage('Trình duyệt chưa phát được audio. Hãy thử lại.');
      }
      return;
    }
    setOnceState('starting');
    const result = await startProgrammeOncePlayback(scopedAudio, acknowledgeOncePlayback);
    if (!mediaCurrent()) return;
    setOnceState(result.state);
    setOnceMessage(result.message);
  }
  function replayQuestion(item: FeedbackItem) {
    const scope = scopeRef.current;
    const generation = mediaGeneration.current;
    if (state.status !== 'ready' || state.form.replayPolicy !== 'allowed' || !active || !playbackUrl || !current(scope)) return;
    setAudioError('');
    replayController.current?.dispose();
    const controller = createProgrammeReplayController(() => audioRef.current);
    replayController.current = controller;
    void controller.replay(state.form.sourceDay && audioVariant !== 'original' ? { start: 0, end: null } : item.audio_window).then((started) => {
      if (current(scope) && generation === mediaGeneration.current && replayController.current === controller && !started) setAudioError('Không phát được đoạn nghe. Bạn có thể thử lại hoặc dùng audio toàn bài.');
    });
  }

  async function retryAudio() {
    const scope = scopeRef.current;
    if (state.status !== 'ready' || !state.form.sourceDay || !current(scope) || audioRetrying) return;
    const day = state.form.sourceDay;
    setAudioRetrying(true);
    try {
      const response = await window.api.getWith<SourceAudio>(`/api/listening/source-collections/80-days/days/${day}/audio`, undefined, apiOpts(scope));
      if (!current(scope) || response.day !== day || !Array.isArray(response.variants)) return;
      setState((value) => value.status === 'ready' ? { ...value, form: { ...value.form, audioVariants: response.variants, questionClips: response.question_clips, audioLoadError: false } } : value);
      setAudioVariant(response.variants.some((variant) => variant.variant_id === 'original') ? 'original' : 'kokoro-v1');
      setAudioError('');
    } catch { if (current(scope)) setAudioError('Chưa tải được audio. Hãy thử lại.'); }
    finally { if (current(scope)) setAudioRetrying(false); }
  }

  if (state.status === 'submitted' || state.status === 'unchecked') {
    const Heading = embedded ? 'h2' : 'h1';
    const heading = (text: string) => <Heading tabIndex={-1} ref={previousHeadingRef}>{text}</Heading>;
    const screen = `programme-runner programme-state shell ${previousSubmit.screen}`;
    if (state.status === 'unchecked') return <Container className={screen}>{heading('Chưa kiểm được bài trước')}<p role="alert">Lần nộp trước chưa có phản hồi, nên cần kiểm lại trước khi mở bài. Câu trả lời của bạn vẫn được giữ.</p><div className={previousSubmit.actions}><button type="button" className={`${previousSubmit.action} ${previousSubmit.primary}`} onClick={onReopen}>Kiểm tra lại</button><a className={previousSubmit.action} href="/listening">Về trang Luyện nghe</a></div></Container>;
    const { attemptId, programmeId } = state.mark;
    const settled = () => forgetSubmit(userId || '', testId, attemptId);
    return <Container className={screen}>{heading('Bài trước của bạn đã nộp xong')}<p role="status">Bạn có thể xem kết quả, hoặc làm lại từ đầu bằng một lượt mới.</p><div className={previousSubmit.actions}><a className={`${previousSubmit.action} ${previousSubmit.primary}`} href={listeningProgrammeResultHref(programmeId, attemptId, params || undefined)} onClick={settled}>Xem kết quả</a><button type="button" className={previousSubmit.action} onClick={() => { settled(); onReopen(); }}>Làm lượt mới</button></div></Container>;
  }
  if (state.status === 'loading') return <ProgrammeFormLoading embedded={embedded} retried={retried} />;
  if (state.status === 'error') return <Container {...stateFocus} className="programme-runner programme-state shell is-error" role="alert"><p>{state.message}</p>{state.canRetry ? <button type="button" className="av-button av-button-primary" onClick={onRetry}>Thử lại</button> : null}<a href="/listening">Về trang Luyện nghe</a></Container>;
  const closedReason = submitClosedFor?.attemptId === state.attemptId ? submitClosedFor.reason : null;
  const closed = closedReason !== null;
  const lessonHref = state.form.programmeId === 'ielts-80-days-listening'
    ? programmeLessonPath(state.form.programmeId, state.form.lessonId, state.form.sourceDay)
    : listeningProgrammeLessonHref(state.form.programmeId, state.form.lessonId, params || undefined);
  const learningControls = <>
<section className="programme-learning-controls" aria-label="Tùy chọn luyện nghe">
  <div><span>Cách luyện</span><div className="programme-segmented" role="group" aria-label="Cách luyện"><button type="button" aria-pressed={mode === 'continuous'} onClick={() => chooseMode('continuous')}>Làm liền mạch</button><button type="button" aria-pressed={mode === 'guided'} onClick={() => chooseMode('guided')}>Luyện từng bước</button></div></div>
  <div><span>Ngôn ngữ câu hỏi</span>{languages.length ? <div className="programme-segmented" role="group" aria-label="Ngôn ngữ câu hỏi"><button type="button" aria-pressed={activeLanguage === 'vi'} onClick={() => chooseLanguage('vi')}>Tiếng Việt</button><button type="button" aria-pressed={activeLanguage === 'en'} onClick={() => chooseLanguage('en')}>English</button></div> : <p className="programme-language-note">Đang hiển thị bản gốc; bản dịch được biên tập dần theo bài.</p>}{bilingualWritten ? <p className="programme-language-note">Đổi ngôn ngữ chỉ đổi câu hỏi, không đổi cách đối chiếu đáp án. Với câu điền, hãy ghi từ hoặc cụm từ nghe được trong audio.</p> : null}</div>
</section>
  </>;
  const guidanceNote = !state.form.guidanceAvailable ? <p className="programme-guidance-unavailable" role="status">Đối chiếu từng câu tạm thời chưa sẵn sàng. Bạn vẫn có thể nghe, trả lời và hoàn thành bài.</p> : null;
  const stage = <section className="programme-learning-stage" aria-label="Câu hỏi luyện nghe">
  <div className="programme-learning-stage__header"><h2 tabIndex={-1} ref={bindGroupHeading}>{mode === 'guided' ? `Tập trung vào câu ${questionLabel(visibleQuestions[0])}${visibleQuestions.length > 1 ? '–' + questionLabel(visibleQuestions.at(-1)) : ''}` : 'Nghe và trả lời theo mạch'}</h2><p>{mode === 'guided' ? `${state.form.sourceBlocks.length ? 'Khối' : 'Câu'} ${selectedGroup + 1}/${groups.length}` : 'Trả lời từng câu, đối chiếu ngay và sửa khi cần.'}</p></div>
  <div className="programme-questions">
{visibleGroups.map((group) => <section className="programme-source-group" key={group.key}>{(sourceBlocks || state.form.sourceBlocks).filter((block) => block.block_id === group.sourceBlockId).map((block) => <ListeningSourceBlock key={block.block_id} block={block} showQuestions={false} />)}{group.questions.map((sourceQuestion) => { const clip = state.form.questionClips?.find((clip) => clip.item_id === sourceQuestion.source_item_id); if (sourceQuestion.supplement) return <ListeningSourceSupplement key={`${sourceQuestion.source_item_id}:${audioVariant}`} question={sourceQuestion.supplement} manifest={manifest || ''} clip={clip} active={active} reload={() => void retryAudio()} />; const question = languages.length ? displayQuestion(sourceQuestion, activeLanguage) as Question : sourceQuestion; const optionLanguage = languages.length ? displayOptionLanguage(sourceQuestion, activeLanguage) : undefined; const item = feedback[question.q_num]; const feedbackFields = feedbackResponseFields(sourceQuestion, item); const referenceAnswer = question.response_type === 'multi_gap_completion' ? displaySourceReferenceAnswer(item?.explanation?.answer, feedbackFields) : item?.expected?.join(' · ') || item?.reference_answers?.join(' · ') || item?.answer_sentence || item?.core_info; const revealing = revealStatus[question.q_num] === 'revealing'; return <article className="programme-question" key={question.q_num}>
  <span className="programme-question__number">{questionLabel(question)}</span><div className="programme-question__body"><p lang={languages.length ? activeLanguage : undefined}>{question.prompt}</p>
  {state.form.sourceDay ? <ListeningQuestionAudio key={`${question.source_item_id}:${audioVariant}:${clip?.url}`} clip={clip} active={active} reload={() => void retryAudio()} /> : null}
  {question.visual_url && state.form.programmeId !== 'ielts-80-days-listening' ? <figure className="programme-question-visual"><div className="programme-question-visual__viewport" role="region" aria-label={`Sơ đồ câu ${question.q_num}, có thể cuộn ngang`} tabIndex={0}><ExamImage src={question.visual_url} alt={question.visual_accessibility || 'Sơ đồ cho câu hỏi'} imageKey={question.q_num} imageLang={languages.length ? activeLanguage : undefined} lang="vi" /></div><figcaption>Trên màn hình nhỏ, vuốt ngang hoặc dùng phím mũi tên để xem toàn bộ sơ đồ.</figcaption></figure> : null}
  {['single_choice', 'map_label'].includes(question.response_type) ? <div className="programme-options">{Object.entries(question.options).map(([key, label]) => <label key={key}><input type="radio" name={`programme-${testId}-q-${question.q_num}`} checked={answers[question.q_num] === key} disabled={closed || submitting || revealing} onChange={() => update(question.q_num, key, true)} /><span lang={optionLanguage}>{!question.source_block_id || /^[A-Za-z]$/.test(key) ? <strong>{key}</strong> : null}{label}</span></label>)}</div> : null}
  {question.response_type === 'multiple_choice' ? <div className="programme-options">{Object.entries(question.options).map(([key, label]) => <label key={key}><input type="checkbox" checked={(answers[question.q_num] || '').split(',').map((value) => value.trim()).includes(key)} disabled={closed || submitting || revealing} onChange={() => toggleMultiple(question, key)} /><span lang={optionLanguage}>{!question.source_block_id || /^[A-Za-z]$/.test(key) ? <strong>{key}</strong> : null}{label}</span></label>)}</div> : null}
  {question.response_type === 'multi_gap_completion' ? <fieldset className="source-multiple-gaps"><legend>Điền từng chỗ trống của câu {questionLabel(question)}</legend>{question.fields?.map((field) => <label key={field.field_id}>{field.prompt}{field.word_limit ? <small>Không quá {field.word_limit} từ cho chỗ trống này.</small> : null}<input {...EXAM_TEXT_INPUT_PROPS} value={readSourceGapAnswers(answers[question.q_num])[field.field_id] || ''} readOnly={closed} disabled={!closed && (submitting || revealing)} onChange={(event) => { const next = { ...readSourceGapAnswers(answers[question.q_num]), [field.field_id]: event.target.value }; update(question.q_num, writeSourceGapAnswers(next)); }} onBlur={() => leaveField(question.q_num, answers[question.q_num] || '')} /></label>)}</fieldset> : null}
  {['short_answer', 'written', 'open_rubric'].includes(question.response_type) ? <textarea {...(question.response_type === 'short_answer' ? EXAM_TEXT_INPUT_PROPS : {})} rows={question.response_type === 'open_rubric' ? 5 : 2} value={answers[question.q_num] || ''} readOnly={closed} disabled={!closed && (submitting || revealing)} onChange={(event) => update(question.q_num, event.target.value)} onBlur={(event) => leaveField(question.q_num, event.target.value)} placeholder="Nhập câu trả lời của bạn" /> : null}
  <div className="programme-question-feedback-action"><button type="button" disabled={!!item || !state.form.guidanceAvailable || !answers[question.q_num]?.trim() || revealing || submitting || closed || revealStatus[question.q_num] === 'unavailable'} onClick={() => void reveal(question.q_num)}>{item ? 'Đã đối chiếu câu này' : revealing ? 'Đang đối chiếu…' : 'Đối chiếu câu này'}</button>{revealStatus[question.q_num] === 'error' ? <p role="alert">Chưa đối chiếu được. Câu trả lời của bạn vẫn còn; hãy thử lại.</p> : null}{revealStatus[question.q_num] === 'unavailable' ? <p role="alert">Lượt luyện hoặc câu hỏi này không còn cho phép đối chiếu. <a href="/listening">Về thư viện nghe</a></p> : null}</div>
  {item ? <section className="programme-question-feedback" aria-label={`Đối chiếu câu ${question.q_num}`}>
    <div className="programme-question-feedback__status"><span>Nhìn lại câu vừa nghe</span><strong>{item.state === 'checked' ? item.correct ? 'Bạn nghe đúng từ lần đầu' : 'Đây là chỗ đáng nghe lại' : 'Tự đối chiếu với gợi ý'}</strong></div>
    <div className="programme-question-feedback__sequence"><div><span>Câu trả lời đầu</span><p>{displaySourceAnswer(item.first_answer, question.response_type, feedbackFields)}</p></div><div><span>Tham chiếu</span><p>{referenceAnswer || 'Xem gợi ý bên dưới'}</p></div><div><span>Bản sửa hiện tại</span><p>{answers[question.q_num] !== item.first_answer ? displaySourceAnswer(answers[question.q_num], question.response_type, feedbackFields) : 'Bạn có thể sửa câu trả lời phía trên'}</p></div></div>
    {!item.explanation && (item.rationale || item.self_review_rationale) ? <p className="programme-question-feedback__rationale">{item.rationale || item.self_review_rationale}</p> : null}
    {item.explanation ? <ListeningSourceExplanation explanation={item.explanation} reviewStatus={item.review_status} provenance={item.answer_provenance} fields={feedbackFields} showSourceReferences={!state.form.sourceDay} /> : null}
    {item.required_facts?.length ? <div className="programme-question-feedback__facts"><span>Ý cần nghe được</span><ul>{item.required_facts.map((fact) => <li key={fact}>{fact}</li>)}</ul></div> : null}
    {item.optional_facts?.length ? <p className="programme-question-feedback__rationale">Ý bổ sung: {item.optional_facts.join(' · ')}</p> : null}
    {item.audio_window?.start != null && state.form.replayPolicy === 'allowed' ? <button className="programme-question-feedback__replay" type="button" onClick={() => replayQuestion(item)}>▶ {state.form.sourceDay && audioVariant !== 'original' || item.audio_granularity === 'whole_day' ? 'Nghe toàn ngày' : item.audio_granularity === 'whole_part' ? 'Nghe lại phần này' : 'Nghe lại đoạn này'}</button> : null}
  </section> : null}
  </div>
</article>; })}</section>)}
  </div>
  {mode === 'guided' ? <nav className="programme-step-actions" aria-label="Chuyển câu hỏi"><button type="button" disabled={selectedGroup === 0} onClick={() => moveToGroup(selectedGroup - 1)}>Câu trước</button><span>Có thể quay lại và sửa câu trả lời bất cứ lúc nào.</span><button type="button" disabled={selectedGroup >= groups.length - 1} onClick={() => moveToGroup(selectedGroup + 1)}>Câu tiếp theo</button></nav> : null}
</section>;
  const submitUncertain = submitUncertainFor === state.attemptId
    ? <div ref={submitNoticeRef} className="programme-submit-uncertain" role="alert"><p>Chưa xác nhận được bài đã nộp hay chưa. Câu trả lời của bạn vẫn được giữ trên máy này.{submitRecheck === 'failed' ? ' Vẫn chưa kiểm tra được, hãy thử lại sau ít phút.' : ''}</p><button type="button" disabled={submitRecheck === 'checking'} onClick={() => void recheckSubmit()}>{submitRecheck === 'checking' ? 'Đang kiểm tra…' : 'Kiểm tra lại lần nộp'}</button></div>
    : closedReason && !roomOn
      ? <div ref={submitNoticeRef} className="programme-submit-uncertain" role="alert"><p>{CLOSED_COPY[closedReason]}</p>{closedReason === 'submitted' ? <button type="button" onClick={openSubmittedResult}>Xem kết quả</button> : <a href={lessonHref}>Về bài học</a>}</div>
      : null;
  if (roomOn) {
    // EXAMLISTENP-0069 FR-001: the one branch point, after every hook.
    const form = state.form;
    const attemptId = state.attemptId;
    const roomSections = programmeRoomSections(groups);
    const sections = roomSections.map(({ id, index, firstQ, lastQ }) => ({ id, kind: 'part' as const, index, firstQ, lastQ }));
    const navQuestions = roomSections.flatMap(({ id, questionNumbers }) => questionNumbers.map((q) => ({ q, sectionId: id, answered: !!answers[q]?.trim(), flagged: false })));
    const currentQ = mode === 'guided' ? groups[selectedGroup]?.questions.find((question) => !question.supplement)?.q_num : undefined;
    const touched = () => Object.fromEntries(programmeAnswerFlushEntries(form.questions, answers).map(({ qNum, value }) => [qNum, value]));
    const flushRoom = async () => {
      const queue = saveQueue.current;
      // Nothing can be saved any more, and the notice already asked to copy what matters.
      if (closedRef.current) return { unsaved: 0 };
      if (!queue || !canWriteRef.current) return { unsaved: Object.keys(pending.current).length };
      Object.values(pending.current).forEach(window.clearTimeout);
      pending.current = {};
      // Leaving or handing over sends only what the server has not acked yet; the
      // final submit still flushes every answer (FR-004). Let the PATCHes already in
      // flight settle first: one of them may land a value the learner has since
      // changed back, so the acked base is only known once they are done (CR #2558).
      try {
        await queue.flush([]);
        const unacked = programmeAnswerFlushEntries(form.questions, answers).filter(({ qNum, value }) => baseRef.current[qNum] !== value);
        await queue.flush(unacked);
        return { unsaved: 0 };
      }
      catch (error) { noteError(error); await settleRefused(error); return { unsaved: 1 }; }
    };
    return <Suspense fallback={<ProgrammeFormLoading embedded={embedded} retried={retried} />}><ProgrammeFormRoom
      active={active}
      embedded={embedded}
      title={form.title}
      attemptId={attemptId}
      ownerKey={userId || ''}
      exitHref={lessonHref}
      saveState={saveState}
      resaveWaiting={resaveWaiting}
      lastSavedAt={lastSavedAt}
      onRetrySave={() => { askedByLearnerRef.current = true; resave.runNow(); askedByLearnerRef.current = false; }}
      sections={sections}
      questions={navQuestions}
      currentQ={currentQ}
      onJump={(q) => { const index = groups.findIndex((group) => group.questions.some((question) => question.q_num === q)); if (index < 0) return; chooseMode('guided'); moveToGroup(index); }}
      revealing={Object.values(revealStatus).includes('revealing')}
      onSubmit={async () => {
        // FR-003: a click during a check waits for it instead of being swallowed.
        await Promise.all([...revealPromises.current.values()].map((operation) => operation.catch(() => undefined)));
        if (!(await submit())) {
          // An unknown outcome closes the box so its own advice and re-check button show;
          // the local copy stays because the submit is not confirmed.
          if (submitHeldRef.current === attemptId) return;
          throw new Error('Chưa hoàn thành được. Câu trả lời của bạn vẫn còn.');
        }
        clearLocalCopy(safeLocalStorage(), { surface: LISTENING_PRACTICE_SURFACE, ownerKey: userId || '', attemptKey: attemptId });
      }}
      flush={flushRoom}
      closed={closedReason ? { text: CLOSED_COPY[closedReason], onOpenResult: closedReason === 'submitted' ? openSubmittedResult : undefined } : undefined}
      losesWork={() => Object.keys(pending.current).length > 0 || saveState === 'saving' || saveState === 'error'}
      secureCopy={() => (draftStore.current as ProgrammeLocalCopyStore | null)?.secure?.(touched()) ?? false}
      session={session}
      reloadFromServer={reloadAnswers}
      onWriteRightChange={onWriteRight}
      ask={ask}
      onAskChoice={(item, choice) => {
        if (!canWriteRef.current) return;
        const value = resolveLegacyDraftChoice(safeLocalStorage(), { attemptId, ownerKey: userId || '', qNum: item.qNum, local: item.local, choice });
        // "Keep saved" answers this line only; picking an answer settles the question.
        setAsk((items) => items.filter((entry) => entry.qNum !== item.qNum || (value === null && entry.local !== item.local)));
        if (value !== null) update(item.qNum, value, true);
      }}
      audio={{
        audioRef,
        version: `${active}:${playbackUrl}`,
        policy: form.replayPolicy === 'once' ? 'once' : 'practice',
        title: form.title,
        available: active && !!playbackUrl,
        onceState,
        onceMessage,
        onOncePlay: () => { if (onceState === 'playing') { void audioRef.current?.play().catch(() => undefined); return; } void controlOnce(); },
        onRetry: form.sourceDay ? () => void retryAudio() : undefined,
      }}
      audioExtras={<>
        {form.sourceDay ? <label>Phiên bản audio <select className="source-audio-select" value={audioVariant} onChange={(event) => setAudioVariant(event.target.value)}><option value="kokoro-v1">Bản luyện nghe</option>{form.audioUrl || form.audioVariants?.some((variant) => variant.variant_id === 'original') ? <option value="original">Bản ghi gốc</option> : null}</select></label> : null}
        {form.sourceDay && (!playbackUrl || form.audioLoadError || audioError) ? <><p role="alert">{form.audioLoadError ? `Chưa tải được danh sách audio.${form.audioUrl ? ' Bạn có thể chọn Bản ghi gốc hoặc tải lại.' : ' Hãy tải lại audio.'}` : 'Bản audio này chưa sẵn sàng để phát.'}</p><button type="button" onClick={() => void retryAudio()} disabled={audioRetrying}>{audioRetrying ? 'Đang tải audio…' : 'Tải lại audio'}</button></> : null}
        <audio ref={bindAudio} src={active ? playbackUrl || undefined : undefined} preload="metadata" hidden onEnded={(event) => { if (form.replayPolicy === 'once' && current(scopeRef.current) && audioRef.current === event.currentTarget) setOnceState('done'); }} onError={(event) => { if (current(scopeRef.current) && audioRef.current === event.currentTarget) setAudioError('Không tải được audio. Hãy thử lại sau.'); }} />
        {audioError ? <p role="alert">{audioError}</p> : null}
        <p>{form.replayPolicy === 'once' ? 'Bài này chỉ cho nghe một lần trong lượt làm hiện tại, không tạm dừng. Chuyển cách luyện không tạo lượt nghe mới.' : form.audioGranularity === 'whole_day' ? 'Audio toàn buổi. Bạn có thể nghe và lặp đoạn của từng câu bên dưới.' : 'Bạn có thể nghe lại toàn bài trong lúc làm hoặc sửa câu trả lời.'}</p>
      </>}
      progress={{
        tried: `${answeredCount}/${form.questions.length} câu đã thử${supplements?.length ? ` · ${supplements.length} câu tự luyện lưu trên thiết bị` : ''}`,
        compared: form.questions.filter((question) => feedback[question.q_num]).map((question) => questionLabel(question)),
      }}
      body={<>{form.sourceDay ? <link rel="stylesheet" href="/css/listening-source-collection.css" /> : null}{learningControls}{guidanceNote}{stage}{submitUncertain}</>}
    /></Suspense>;
  }
  return <Container {...stateFocus} className={`programme-runner shell${state.form.sourceDay ? ' is-source-practice' : ''}`}>
    {state.form.sourceDay ? <link rel="stylesheet" href="/css/listening-source-collection.css" /> : null}
    <header className="programme-runner__header">{!embedded ? <a href={lessonHref}>← Bài học</a> : null}<div><p>Luyện nghe theo nhịp của bạn</p><h1>{state.form.title}</h1><span>Nghe, thử trả lời và sửa lại. Đây không phải bài tính band IELTS.</span></div><span>{answeredCount}/{state.form.questions.length} câu đã thử{supplements?.length ? ` · ${supplements.length} câu tự luyện lưu trên thiết bị` : ''}</span></header>
    {learningControls}
    {guidanceNote}
    <div className="programme-learning-workspace">
      <aside className="programme-audio" aria-label="Audio và tiến độ bài nghe">
        <h2>Nghe và khám phá</h2>
        {state.form.sourceDay ? <label>Phiên bản audio <select className="source-audio-select" value={audioVariant} onChange={(event) => setAudioVariant(event.target.value)}><option value="kokoro-v1">Bản luyện nghe</option>{state.form.audioUrl || state.form.audioVariants?.some((variant) => variant.variant_id === 'original') ? <option value="original">Bản ghi gốc</option> : null}</select></label> : null}
        {state.form.sourceDay && (!playbackUrl || state.form.audioLoadError || audioError) ? <><p role="alert">{state.form.audioLoadError ? `Chưa tải được danh sách audio.${state.form.audioUrl ? ' Bạn có thể chọn Bản ghi gốc hoặc tải lại.' : ' Hãy tải lại audio.'}` : 'Bản audio này chưa sẵn sàng để phát.'}</p><button type="button" onClick={() => void retryAudio()} disabled={audioRetrying}>{audioRetrying ? 'Đang tải audio…' : 'Tải lại audio'}</button></> : null}
        {state.form.replayPolicy === 'once' ? <><audio ref={bindAudio} src={active ? playbackUrl || undefined : undefined} preload="metadata" onEnded={(event) => { if (current(scopeRef.current) && audioRef.current === event.currentTarget) setOnceState('done'); }} onError={(event) => { if (current(scopeRef.current) && audioRef.current === event.currentTarget) setAudioError('Không tải được audio. Hãy thử lại sau.'); }} /><button type="button" onClick={() => void controlOnce()} disabled={onceState === 'starting' || onceState === 'done'}>{onceState === 'ready' ? '▶ Bắt đầu lượt nghe duy nhất' : onceState === 'starting' ? 'Đang bắt đầu…' : onceState === 'playing' ? 'Tạm dừng' : onceState === 'paused' ? 'Tiếp tục nghe' : onceState === 'unconfirmed' ? 'Xác nhận lượt nghe' : 'Đã sử dụng lượt nghe'}</button>{onceMessage ? <p role="status">{onceMessage}</p> : null}</> : <audio ref={bindAudio} src={active ? playbackUrl || undefined : undefined} controls preload="metadata" onPlay={(event) => pauseOtherListeningAudio(event.currentTarget)} onError={(event) => { if (current(scopeRef.current) && audioRef.current === event.currentTarget) setAudioError('Không tải được audio. Hãy thử lại sau.'); }} />}
        {audioError ? <p role="alert">{audioError}</p> : null}
        <p>{state.form.replayPolicy === 'once' ? 'Bài này chỉ cho phép bắt đầu audio một lần trong lượt làm hiện tại. Chuyển cách luyện không tạo lượt nghe mới.' : state.form.audioGranularity === 'whole_day' ? 'Audio toàn buổi. Bạn có thể nghe và lặp đoạn của từng câu bên dưới.' : 'Bạn có thể nghe lại toàn bài trong lúc làm hoặc sửa câu trả lời.'}</p>
        <div className="programme-learning-progress"><strong>Đường nghe</strong><span>{answeredCount}/{state.form.questions.length} câu đã thử · {Object.keys(feedback).length} câu đã đối chiếu</span><ol aria-label="Tiến độ các câu hỏi">{groups.map((group, index) => <li key={group.key} data-current={mode === 'guided' && index === selectedGroup} data-answered={group.questions.every((question) => !!answers[question.q_num]?.trim())} data-revealed={group.questions.every((question) => !question.supplement && !!feedback[question.q_num])}><button type="button" onClick={() => { chooseMode('guided'); moveToGroup(index); }} aria-label={`Đến câu ${questionLabel(group.questions[0])}${feedback[group.questions[0].q_num] ? ', đã đối chiếu' : ''}`}>{questionLabel(group.questions[0])}</button></li>)}</ol></div>
      </aside>
      {stage}
    </div>
    {submitUncertain}
    <footer className="programme-submit"><span aria-live="polite">{closed ? 'Lượt làm đã đóng' : submitFailed ? 'Chưa hoàn thành được. Câu trả lời đã lưu, hãy bấm lại.' : saveState === 'saving' ? 'Đang lưu…' : saveState === 'saved' ? 'Đã lưu' : saveState === 'error' ? 'Có câu chưa lưu được — hãy thử lại' : 'Câu trả lời được tự động lưu'}{Object.keys(feedback).length ? ' · Lượt học có hỗ trợ' : ''}</span><button type="button" onClick={() => void submit()} disabled={closed || submitting || Object.values(revealStatus).includes('revealing')}>{submitting && !submitUncertain ? 'Đang hoàn thành…' : 'Hoàn thành và xem lại'}</button></footer>
  </Container>;
}
