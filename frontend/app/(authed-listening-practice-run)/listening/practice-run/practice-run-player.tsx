'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAuth } from '@/lib/auth/auth-provider';
import { coreOperationRequest } from '@/lib/core-operation-intent.mjs';
import {
  firstPracticeUnsettledIndex,
  isChoicePracticeQuestion,
  normalizePracticeAttempt,
  normalizePracticeCheck,
  normalizePracticeResume,
  normalizePracticeRunTest,
  normalizePracticeStart,
  normalizePracticeSubmit,
  normalizePracticeWindows,
  practiceRunParams,
} from '@/lib/listening-practice-run-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { fetchNextListeningTest, type NextListeningTestLink } from '@/lib/next-library-item.mjs';
import { CambridgeCohortNotice, isCambridgeCohortDeniedError } from '@/components/cambridge-cohort-notice';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';

type Phase = 'loading' | 'ready' | 'summary' | 'error' | 'start-uncertain' | 'submit-retry' | 'submit-uncertain' | 'closed';
/** Why the attempt takes no more work: past its 24 hours, replaced by a newer attempt, or that newer one is over too. */
type ClosedReason = 'expired' | 'abandoned' | 'none-open';
type AudioPlayerElement = HTMLElement & {
  reset?: () => void;
  play?: () => Promise<void> | void;
  pause?: () => void;
};
type PendingCheck = { qNum: number; answer: string; reveal: boolean };
type SubmitOutcome = { summary: any | null; retrySafe: boolean; uncertain: boolean; closed?: ClosedReason };

/** Words of the "attempt closed" screen; both trees show the same ones. */
export const CLOSED_ATTEMPT_TITLE = 'Lượt luyện này đã đóng';
export const CLOSED_ATTEMPT_COPY: Record<ClosedReason, { text: string; action: string }> = {
  expired: {
    text: 'Lượt luyện chỉ mở trong 24 giờ kể từ lúc bắt đầu nên không chấm tiếp hay nộp được nữa. Bạn có thể làm lại từ câu 1.',
    action: 'Làm lượt mới',
  },
  abandoned: {
    text: 'Bạn đã bắt đầu một lượt khác cho bài này nên lượt ở đây không chấm tiếp được.',
    action: 'Mở lượt đang làm',
  },
  'none-open': {
    text: 'Lượt kia đã nộp hoặc đã đóng nên bài này không còn lượt nào đang làm. Bạn có thể làm lại từ câu 1.',
    action: 'Làm lượt mới',
  },
};
export const SUBMITTED_ELSEWHERE_TEXT = 'Bài này đã được nộp ở một thẻ khác.';

function statusOf(error: unknown) {
  const value = Number((error as { status?: unknown })?.status);
  return Number.isInteger(value) ? value : null;
}

function loadCopy(error: unknown) {
  const status = statusOf(error);
  if (status === 404) return 'Bài luyện không tồn tại hoặc chưa được xuất bản.';
  if (status === 422) return 'Bài luyện chưa có audio sẵn sàng.';
  if (status === 401) return 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
  return 'Không tải được bài luyện. Vui lòng thử lại.';
}

function questionNumbers(test: any) {
  return test.questions.map((question: any) => question.qNum);
}

/** The signed-in account and the practice test named by the link; shared by both trees. */
export function usePracticeRunTarget() {
  const searchParams = useSearchParams();
  const { status, user } = useAuth();
  const params = useMemo(() => {
    try { return practiceRunParams(`?${searchParams?.toString() || ''}`); }
    catch { return null; }
  }, [searchParams]);

  // G02-T11: a link without its practice test goes back to quick practice.
  useEffect(() => {
    if (status === 'signed-in' && !params) leaveForParent('/listening/practice');
  }, [params, status]);

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  return { status, user, params };
}

export function ListeningPracticeRun() {
  const { status, user, params } = usePracticeRunTarget();
  if (status !== 'signed-in' || !user?.id) {
    return <main className="lpr-next-shell"><p className="lpr-next-state">Đang xác thực…</p></main>;
  }
  if (!params) {
    return <main className="lpr-next-shell">
      <a className="lpr-next-back" href="/listening/practice">← Quay lại Luyện nhanh</a>
      <header className="lpr-next-header">
        <h1>Luyện nhanh · …</h1>
      </header>
      <div className="lpr-next-state is-error" role="alert">Thiếu mã bài luyện.</div>
    </main>;
  }
  return <PracticeWorkspace accountId={user.id} testId={params.testId} key={`${user.id}:${params.testId}`} />;
}

/** One practice run: attempt, checks and submit with their reconciliation; shared by both trees. */
export function usePracticeRun({ accountId, testId }: { accountId: string; testId: string }) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState('');
  const [cambridgeBlocked, setCambridgeBlocked] = useState(false);
  const [test, setTest] = useState<any>(null);
  const [windows, setWindows] = useState<Map<number, any>>(new Map());
  const [windowsUnavailable, setWindowsUnavailable] = useState(false);
  const [attemptId, setAttemptId] = useState('');
  const [index, setIndex] = useState(0);
  const [answer, setAnswer] = useState('');
  const [verdicts, setVerdicts] = useState<Map<number, boolean>>(new Map());
  const [result, setResult] = useState<any>(null);
  const [wrongTries, setWrongTries] = useState(0);
  const [settled, setSettled] = useState(false);
  const [wholeClip, setWholeClip] = useState(false);
  const [busy, setBusy] = useState(false);
  const [inlineError, setInlineError] = useState('');
  const [pendingCheck, setPendingCheck] = useState<PendingCheck | null>(null);
  const [summary, setSummary] = useState<any>(null);
  const [submitRetrySafe, setSubmitRetrySafe] = useState(false);
  const [closedReason, setClosedReason] = useState<ClosedReason>('expired');
  const [submittedElsewhere, setSubmittedElsewhere] = useState(false);
  const [runNonce, setRunNonce] = useState(0);
  const [nextPractice, setNextPractice] = useState<NextListeningTestLink | null>(null);
  const audioRef = useRef<AudioPlayerElement | null>(null);
  const generationRef = useRef(0);
  const accountRef = useRef(accountId);
  const startPromiseRef = useRef<Promise<any> | null>(null);
  const openOnlyRef = useRef(false);
  const submitPromiseRef = useRef<Promise<SubmitOutcome> | null>(null);
  accountRef.current = accountId;

  const activeQuestion = test?.questions?.[index] || null;
  const activeWindow = activeQuestion
    ? ((result?.qNum === activeQuestion.qNum ? result.audioWindow : null)
      || windows.get(activeQuestion.qNum) || null)
    : null;
  const looping = Boolean(result && !result.correct && !result.revealed && !wholeClip && activeWindow);

  const get = useCallback((path: string, signal?: AbortSignal) => (
    window.api.getWith<unknown>(path, {}, { noRedirect: true, ...(signal ? { signal } : {}) })
  ), []);
  const post = useCallback((path: string, body: object, headers: Record<string, string> = {}) => (
    window.api.postWith<unknown>(path, body, headers, { noRedirect: true })
  ), []);

  const checkQuestion = useCallback(async (id: string, request: PendingCheck) => {
    const path = `/api/listening/tests/attempts/${encodeURIComponent(id)}/check`;
    // Revealing an answer is read-only, not a learner answer submission.
    if (request.reveal) {
      return normalizePracticeCheck(await post(path, { q_num: request.qNum, reveal: true }),
        request.qNum, { reveal: true });
    }
    const body = { q_num: request.qNum, user_answer: request.answer };
    const reply = await coreOperationRequest({
      accountId, method: 'POST', path, input: body, slot: String(request.qNum),
      acknowledged: (value: unknown) => Boolean(normalizePracticeCheck(value, request.qNum)),
    }, (headers: Record<string, string>) => post(path, body, headers));
    // Validate again outside best-effort metadata cleanup: malformed replies
    // must still reach the existing error UI, never become a learner verdict.
    return normalizePracticeCheck(reply, request.qNum);
  }, [accountId, post]);

  const readOpenAttempt = useCallback(async (numbers: number[], signal?: AbortSignal) => (
    normalizePracticeResume(await get(
      `/api/listening/tests/${encodeURIComponent(testId)}/attempts/in-progress`, signal,
    ), numbers)
  ), [get, testId]);

  const ensureAttempt = useCallback(async (numbers: number[], signal: AbortSignal, freshAttempt = false) => {
    const open = await readOpenAttempt(numbers, signal);
    if (open) return open;
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!startPromiseRef.current) {
      const path = `/api/listening/tests/${encodeURIComponent(testId)}/attempts`;
      startPromiseRef.current = coreOperationRequest({
        accountId, method: 'POST', path, input: {}, fresh: freshAttempt,
        acknowledged: (value: any) => Boolean(value?.attemptId),
      }, async (headers: Record<string, string>) => {
        try {
          const ack = normalizePracticeStart(await post(path, {}, headers));
          return Object.freeze({ attemptId: ack.attemptId, startedAt: null, answers: Object.freeze([]) });
        } catch (startError) {
          try {
            const reconciled = await readOpenAttempt(numbers);
            if (reconciled) return reconciled;
          } catch {}
          const uncertain = new Error('practice-run-start-uncertain');
          (uncertain as any).cause = startError;
          throw uncertain;
        }
      });
    }
    return startPromiseRef.current;
  }, [accountId, post, readOpenAttempt, testId]);

  const readAttempt = useCallback(async (id: string, numbers: number[]) => (
    // A read that never answers must not keep the check button or the submit busy for good.
    normalizePracticeAttempt(await withDeadline(get(`/api/listening/tests/attempts/${encodeURIComponent(id)}`)), id, numbers)
  ), [get]);

  const closeRun = useCallback((reason: ClosedReason) => {
    audioRef.current?.pause?.();
    setPendingCheck(null); setInlineError(''); setSubmitRetrySafe(false); setError('');
    setClosedReason(reason); setPhase('closed');
  }, []);

  /**
   * A check or reveal the server refused: is the attempt itself over? 410 says so by itself, since
   * reading the attempt still answers in_progress past its 24 hours. 409 and 422 need one read.
   * `closed`: the screen has changed, or this run is no longer the one on screen. `open`: the server
   * confirms the attempt still takes work. `unknown`: any other failure, or the read failed too.
   */
  const settleRefusedCheck = useCallback(async (
    id: string, numbers: number[], refusal: unknown, current: () => boolean,
  ): Promise<'closed' | 'open' | 'unknown'> => {
    const status = statusOf(refusal);
    if (status === 410) {
      if (current()) closeRun('expired');
      return 'closed';
    }
    if (status !== 409 && status !== 422) return 'unknown';
    let attempt;
    try { attempt = await readAttempt(id, numbers); }
    catch { return current() ? 'unknown' : 'closed'; }
    if (!current()) return 'closed';
    if (attempt.status === 'in_progress') return 'open';
    if (attempt.status === 'abandoned') { closeRun('abandoned'); return 'closed'; }
    audioRef.current?.pause?.();
    setPendingCheck(null); setInlineError(''); setError('');
    setSummary(attempt.summary); setSubmittedElsewhere(true); setPhase('summary');
    return 'closed';
  }, [closeRun, readAttempt]);

  const submitWithReconciliation = useCallback(async (id: string, numbers: number[]): Promise<SubmitOutcome> => {
    if (!submitPromiseRef.current) {
      const path = `/api/listening/tests/attempts/${encodeURIComponent(id)}/submit`;
      const pending: Promise<SubmitOutcome> = coreOperationRequest({
        accountId, method: 'POST', path, input: { questionNums: [...numbers] },
        acknowledged: (value: SubmitOutcome) => Boolean(value.summary),
      }, async (headers: Record<string, string>): Promise<SubmitOutcome> => {
        try {
          return {
            summary: normalizePracticeSubmit(await post(path, {}, headers), id, numbers),
            retrySafe: false,
            uncertain: false,
          };
        } catch (submitError) {
          // The server answers 410 only for an attempt never submitted, and submitting it again gets 410 again.
          const expired = statusOf(submitError) === 410;
          const closed = (reason: ClosedReason): SubmitOutcome => (
            { summary: null, retrySafe: false, uncertain: false, closed: reason });
          try {
            const canonical = await readAttempt(id, numbers);
            if (canonical.status === 'submitted') {
              return { summary: canonical.summary, retrySafe: false, uncertain: false };
            }
            if (canonical.status === 'abandoned') return closed('abandoned');
            return expired ? closed('expired') : { summary: null, retrySafe: true, uncertain: false };
          } catch {
            return expired ? closed('expired') : { summary: null, retrySafe: false, uncertain: true };
          }
        }
      });
      submitPromiseRef.current = pending.finally(() => { submitPromiseRef.current = null; });
    }
    return submitPromiseRef.current;
  }, [accountId, post, readAttempt]);

  const applySubmitOutcome = useCallback((outcome: SubmitOutcome) => {
    if (outcome.summary) {
      audioRef.current?.pause?.();
      setSummary(outcome.summary); setPhase('summary'); setSubmitRetrySafe(false); setError('');
      return;
    }
    if (outcome.closed) { closeRun(outcome.closed); return; }
    if (outcome.retrySafe) {
      setSubmitRetrySafe(true); setInlineError(''); setPhase('submit-retry');
      return;
    }
    setError('Chưa xác nhận được bài đã nộp hay chưa. Hệ thống sẽ không tự gửi lại để tránh nộp hai lần.');
    setPhase('submit-uncertain');
  }, [closeRun]);

  useEffect(() => {
    const controller = new AbortController();
    const generation = ++generationRef.current;
    const current = () => generationRef.current === generation && accountRef.current === accountId;
    setPhase('loading'); setError(''); setCambridgeBlocked(false);

    void (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith && !!window.api?.postWith,
        'window.api (Listening practice run)',
      );
      if (!ready) throw new Error('practice-run-api-unavailable');
      const normalizedTest = normalizePracticeRunTest(await get(
        `/api/listening/tests/${encodeURIComponent(testId)}`, controller.signal,
      ), testId);
      if (!current() || controller.signal.aborted) return;
      setTest(normalizedTest);
      const numbers = questionNumbers(normalizedTest);
      let rawWindows: unknown = null;
      try {
        rawWindows = await get(
          `/api/listening/tests/${encodeURIComponent(testId)}/practice-windows`, controller.signal,
        );
      } catch (caught) {
        if (controller.signal.aborted || !current()) return;
        setWindows(new Map()); setWindowsUnavailable(true);
      }
      if (rawWindows) {
        const normalizedWindows = normalizePracticeWindows(rawWindows, testId, numbers);
        if (!current()) return;
        setWindows(normalizedWindows); setWindowsUnavailable(false);
      }
      // "Mở lượt đang làm" never starts an attempt: starting one is the learner's own choice.
      const attempt = openOnlyRef.current
        ? await readOpenAttempt(numbers, controller.signal)
        : await ensureAttempt(numbers, controller.signal, runNonce > 0);
      if (!current()) return;
      if (!attempt) { closeRun('none-open'); return; }
      setAttemptId(attempt.attemptId);
      const restored = new Map<number, boolean>();
      for (const stored of attempt.answers) {
        let checked;
        try {
          checked = await checkQuestion(attempt.attemptId, {
            qNum: stored.qNum, answer: stored.userAnswer, reveal: false,
          });
        } catch (refusal) {
          if (await settleRefusedCheck(attempt.attemptId, numbers, refusal, current) === 'closed') return;
          throw refusal;
        }
        if (!current()) return;
        restored.set(stored.qNum, checked.canonicalCorrect);
      }
      setVerdicts(restored);
      const resumeIndex = firstPracticeUnsettledIndex(normalizedTest.questions, restored);
      if (resumeIndex >= normalizedTest.questions.length) {
        const outcome = await submitWithReconciliation(attempt.attemptId, numbers);
        if (current()) applySubmitOutcome(outcome);
        return;
      }
      setIndex(resumeIndex); setPhase('ready');
    })().catch((caught: unknown) => {
      if (!current() || (caught instanceof DOMException && caught.name === 'AbortError')) return;
      if ((caught as Error)?.message === 'practice-run-start-uncertain') {
        setError('Chưa xác nhận được lượt làm bài đã được tạo hay chưa. Hệ thống sẽ không tự tạo lại để tránh xóa tiến độ.');
        setPhase('start-uncertain');
      } else if (isCambridgeCohortDeniedError(caught)) {
        setCambridgeBlocked(true);
        setPhase('error');
      } else {
        setError(loadCopy(caught)); setPhase('error');
      }
    });
    return () => { controller.abort(); generationRef.current += 1; };
  }, [accountId, applySubmitOutcome, checkQuestion, closeRun, ensureAttempt, get, readOpenAttempt, runNonce, settleRefusedCheck, submitWithReconciliation, testId]);

  useEffect(() => {
    if (phase !== 'summary' || !testId) {
      setNextPractice(null);
      return undefined;
    }
    const controller = new AbortController();
    void fetchNextListeningTest({
      fetchPage: get,
      currentId: testId,
      testType: 'practice',
      from: 'practice',
      signal: controller.signal,
    }).then((resolved) => {
      if (!controller.signal.aborted) setNextPractice(resolved);
    });
    return () => controller.abort();
  }, [get, phase, testId]);

  const reloadRun = useCallback((openOnly: boolean) => {
    openOnlyRef.current = openOnly;
    audioRef.current?.pause?.();
    startPromiseRef.current = null;
    setSummary(null);
    setResult(null);
    setIndex(0);
    setAnswer('');
    setVerdicts(new Map());
    setWrongTries(0);
    setSettled(false);
    setWholeClip(false);
    setInlineError('');
    setPendingCheck(null);
    setSubmitRetrySafe(false);
    setError('');
    setSubmittedElsewhere(false);
    setNextPractice(null);
    setRunNonce((value) => value + 1);
  }, []);
  const restartPractice = useCallback(() => reloadRun(false), [reloadRun]);
  /** The one button of the "attempt closed" screen. */
  const leaveClosed = useCallback(() => reloadRun(closedReason === 'abandoned'), [closedReason, reloadRun]);

  useEffect(() => {
    setAnswer(''); setResult(null); setWrongTries(0); setSettled(false);
    setWholeClip(false); setInlineError(''); setPendingCheck(null); setSubmitRetrySafe(false);
  }, [index]);

  useEffect(() => {
    const player = audioRef.current;
    if (!player || phase !== 'ready') return;
    player.reset?.();
    if (looping) Promise.resolve(player.play?.()).catch(() => {});
  }, [activeWindow?.end, activeWindow?.start, index, looping, phase, wholeClip]);

  const applyCheck = useCallback((checked: any) => {
    if (!activeQuestion || checked.qNum !== activeQuestion.qNum) return;
    setVerdicts((current) => new Map(current).set(checked.qNum, checked.canonicalCorrect));
    setResult(checked); setPendingCheck(null); setInlineError('');
    if (checked.correct || checked.revealed) setSettled(true);
    else setWrongTries((count) => count + 1);
  }, [activeQuestion]);

  const sendCheck = useCallback(async (request: PendingCheck) => {
    if (!attemptId || busy || !activeQuestion || request.qNum !== activeQuestion.qNum) return;
    const generation = generationRef.current;
    const current = () => generationRef.current === generation && accountRef.current === accountId;
    setBusy(true); setPendingCheck(request); setInlineError('');
    try {
      const checked = await checkQuestion(attemptId, request);
      if (current()) applyCheck(checked);
    } catch (refusal) {
      const attempt = await settleRefusedCheck(attemptId, questionNumbers(test), refusal, current);
      if (attempt === 'closed' || !current()) return;
      if (request.reveal && attempt === 'open' && statusOf(refusal) === 422) {
        // No reveal for this question (another tab got it right first, or no answer was saved): asking again
        // is refused again, so give the box back instead.
        setPendingCheck(null);
        setInlineError('Chưa xem được đáp án câu này. Bạn trả lời lại rồi bấm Kiểm tra.');
        return;
      }
      setInlineError(request.reveal
        ? 'Chưa lấy được đáp án. Bạn có thể thử lại đúng yêu cầu này.'
        : 'Chưa nhận được kết quả chấm. Giữ nguyên câu trả lời và thử chấm lại để bảo toàn lần trả lời đầu.');
    } finally { setBusy(false); }
  }, [accountId, activeQuestion, applyCheck, attemptId, busy, checkQuestion, settleRefusedCheck, test]);

  const checkAnswer = useCallback(() => {
    if (!activeQuestion || settled || pendingCheck) return;
    const value = answer.trim();
    if (!value) { setInlineError('Hãy chọn hoặc nhập câu trả lời trước.'); return; }
    void sendCheck({ qNum: activeQuestion.qNum, answer: value, reveal: false });
  }, [activeQuestion, answer, pendingCheck, sendCheck, settled]);

  const finish = useCallback(async () => {
    if (!test || !attemptId || busy) return;
    setBusy(true); setInlineError(''); setSubmitRetrySafe(false);
    const outcome = await submitWithReconciliation(attemptId, questionNumbers(test));
    if (accountRef.current === accountId) applySubmitOutcome(outcome);
    setBusy(false);
  }, [accountId, applySubmitOutcome, attemptId, busy, submitWithReconciliation, test]);

  const next = useCallback(() => {
    if (!test || !settled) return;
    if (index < test.questions.length - 1) setIndex((value) => value + 1);
    else void finish();
  }, [finish, index, settled, test]);

  const onAnswerKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !(event.metaKey || event.ctrlKey)) {
      event.preventDefault(); checkAnswer();
    }
  };

  return {
    phase, error, cambridgeBlocked, test, windowsUnavailable, attemptId, index, answer, setAnswer, verdicts,
    result, wrongTries, settled, wholeClip, setWholeClip, busy, inlineError, pendingCheck, summary,
    submitRetrySafe, closedReason, submittedElsewhere, nextPractice, audioRef, activeQuestion, activeWindow, looping, restartPractice, leaveClosed,
    sendCheck, checkAnswer, finish, next, onAnswerKey,
  };
}

function PracticeWorkspace(target: { accountId: string; testId: string }) {
  const {
    phase, error, cambridgeBlocked, test, windowsUnavailable, index, answer, setAnswer, verdicts,
    result, wrongTries, settled, wholeClip, setWholeClip, busy, inlineError, pendingCheck, summary,
    submitRetrySafe, closedReason, submittedElsewhere, nextPractice, audioRef, activeQuestion, activeWindow, looping, restartPractice, leaveClosed,
    sendCheck, checkAnswer, finish, next, onAnswerKey,
  } = usePracticeRun(target);
  if (phase === 'loading') return <main className="lpr-next-shell"><p className="lpr-next-state" role="status">Đang tải bài luyện…</p></main>;
  if (phase === 'error' && cambridgeBlocked) {
    return (
      <main className="lpr-next-shell">
        <CambridgeCohortNotice skill="listening" backHref="/listening/practice" backLabel="← Quay lại Luyện nhanh" />
      </main>
    );
  }
  if (phase === 'error' || phase === 'start-uncertain' || phase === 'submit-uncertain') {
    return <main className="lpr-next-shell">
      <a className="lpr-next-back" href="/listening/practice">← Quay lại Luyện nhanh</a>
      <div className="lpr-next-state is-error" role="alert"><strong>Không thể tiếp tục</strong><span>{error}</span></div>
      <div className="lpr-next-actions">
        <button className="lpr-next-button is-secondary" type="button" onClick={() => window.location.reload()}>Kiểm tra lại trạng thái</button>
        <a className="lpr-next-button" href="/listening/practice">Về thư viện</a>
      </div>
    </main>;
  }
  if (phase === 'summary' && summary) {
    return <main className="lpr-next-shell">
      <a className="lpr-next-back" href="/listening/practice">← Quay lại Luyện nhanh</a>
      <header className="lpr-next-header"><p className="lpr-next-eyebrow">Hoàn thành · lần nghe đầu</p><h1>{test?.title}</h1></header>
      {submittedElsewhere ? <div className="lpr-next-notice" role="status">{SUBMITTED_ELSEWHERE_TEXT}</div> : null}
      <section className="lpr-next-summary" aria-labelledby="lpr-summary-title">
        <div className="lpr-next-score"><strong id="lpr-summary-title">{summary.score} / {summary.maxScore}</strong><span>câu đúng ngay lần nghe đầu</span></div>
        <p>Điểm chỉ dùng câu trả lời đầu tiên. Những lần nghe lại giúp bạn sửa tai nghe, nhưng không viết lại kết quả ban đầu.</p>
        <ul>{summary.perQuestion.map((row: any) => <li className={row.correct ? 'is-correct' : 'is-wrong'} key={row.qNum}>
          <span aria-hidden="true">{row.correct ? '✓' : '✗'}</span><span><strong>Câu {row.qNum}</strong> — {row.expected}</span>
        </li>)}</ul>
        <section className="lpr-next-next" aria-labelledby="lpr-next-title">
          <h2 id="lpr-next-title">Làm gì tiếp</h2>
          <div className="lpr-next-actions">
            <button className="lpr-next-button is-secondary" type="button" onClick={restartPractice}>Làm lại</button>
            {nextPractice ? <a className="lpr-next-button" href={nextPractice.href}>Bài kế: {nextPractice.title} <span aria-hidden="true">→</span></a> : null}
            <a className="lpr-next-button is-secondary" href="/listening/practice">Về thư viện Luyện nhanh</a>
          </div>
        </section>
      </section>
    </main>;
  }
  if (phase === 'closed') {
    return <main className="lpr-next-shell">
      <a className="lpr-next-back" href="/listening/practice">← Quay lại Luyện nhanh</a>
      <header className="lpr-next-header"><h1>{test?.title}</h1></header>
      <div className="lpr-next-state is-warning" role="alert">
        <strong>{CLOSED_ATTEMPT_TITLE}</strong>
        <span>{CLOSED_ATTEMPT_COPY[closedReason].text}</span>
      </div>
      <div className="lpr-next-actions">
        <button className="lpr-next-button" type="button" onClick={leaveClosed}>{CLOSED_ATTEMPT_COPY[closedReason].action}</button>
        <a className="lpr-next-button is-secondary" href="/listening/practice">Về thư viện</a>
      </div>
    </main>;
  }
  if (phase === 'submit-retry') {
    return <main className="lpr-next-shell">
      <a className="lpr-next-back" href="/listening/practice">← Quay lại Luyện nhanh</a>
      <header className="lpr-next-header"><p className="lpr-next-eyebrow">Đối chiếu lượt nộp</p><h1>{test?.title}</h1></header>
      <div className="lpr-next-state is-warning" role="status">
        <strong>Bài vẫn chưa được nộp</strong>
        <span>Máy chủ đã xác nhận lượt làm còn ở trạng thái đang làm. Bạn có thể nộp lại mà không tạo thêm lượt mới.</span>
      </div>
      <div className="lpr-next-actions">
        <button className="lpr-next-button" type="button" disabled={busy || !submitRetrySafe} onClick={() => void finish()}>Nộp lại sau khi đã đối chiếu</button>
        <a className="lpr-next-button is-secondary" href="/listening/practice">Về thư viện</a>
      </div>
    </main>;
  }

  const progress = test?.questions || [];
  const scopeStart = !wholeClip && activeWindow ? activeWindow.start : undefined;
  const scopeEnd = !wholeClip && activeWindow ? activeWindow.end : undefined;
  return <main className="lpr-next-shell">
    <a className="lpr-next-back" href="/listening/practice">← Quay lại Luyện nhanh</a>
    <header className="lpr-next-header">
      <p className="lpr-next-eyebrow">Luyện nhanh · chấm từng câu</p>
      <h1>{test?.title}</h1>
      <p>{progress.length} câu · nghe lại thoải mái · điểm tính lần đầu</p>
    </header>

    {windowsUnavailable ? <div className="lpr-next-notice" role="status">Không tải được đoạn nghe theo câu; bạn vẫn có thể luyện bằng toàn bộ audio.</div> : null}
    <section className="lpr-next-progress" aria-label="Tiến độ các câu">
      <span>Câu <strong>{index + 1} / {progress.length}</strong></span>
      <div className="lpr-next-dots" role="list">{progress.map((question: any, itemIndex: number) => {
        const canonical = verdicts.get(question.qNum);
        const state = canonical === true ? ' is-correct' : canonical === false ? ' is-wrong' : '';
        return <span className={`lpr-next-dot${itemIndex === index ? ' is-current' : ''}${state}`} role="listitem" key={question.qNum} />;
      })}</div>
    </section>

    <section className="lpr-next-audio" aria-label="Audio bài luyện">
      <audio-player
        ref={(node) => { audioRef.current = node as AudioPlayerElement | null; }}
        src={test?.audioUrl}
        duration-hint={test?.audioDuration ?? undefined}
        segment-start={scopeStart}
        segment-end={scopeEnd}
        auto-loop={looping ? 'true' : undefined}
        compact=""
      />
      {activeWindow ? <button className="lpr-next-link-button" type="button" disabled={busy || Boolean(pendingCheck)} onClick={() => setWholeClip((value) => !value)}>
        {wholeClip ? '↩ Nghe đoạn của câu này' : '▶ Nghe cả bài'}
      </button> : null}
    </section>

    {activeQuestion ? <section className="lpr-next-question" aria-labelledby="lpr-question-title">
      {activeQuestion.instruction ? <p className="lpr-next-instruction">{activeQuestion.instruction}</p> : null}
      <h2 id="lpr-question-title"><span>{activeQuestion.qNum}.</span> {activeQuestion.prompt || 'Chọn câu trả lời đúng.'}</h2>
      {isChoicePracticeQuestion(activeQuestion) ? <div className="lpr-next-options">{activeQuestion.options.map((option: any) => <label className={answer === option.letter ? 'is-selected' : ''} key={option.letter}>
        <input type="radio" name={`practice-q-${activeQuestion.qNum}`} value={option.letter} checked={answer === option.letter} disabled={busy || settled || Boolean(pendingCheck)} onChange={() => setAnswer(option.letter)} />
        <strong>{option.letter}</strong><span>{option.text}</span>
      </label>)}</div> : <>
        <input
          className="lpr-next-input" aria-label={`Câu trả lời câu ${activeQuestion.qNum}`}
          {...EXAM_TEXT_INPUT_PROPS}
          value={answer} disabled={busy || settled || Boolean(pendingCheck)}
          onChange={(event) => setAnswer(event.target.value)} onKeyDown={onAnswerKey}
        />
        <p className="lr-telex-hint" role="status">
          {hasVietnameseLetters(answer) ? TELEX_WARNING_TEXT : ''}
        </p>
      </>}

      {result ? <div className={`lpr-next-verdict ${result.correct ? 'is-correct' : 'is-wrong'}`} role="status">
        {result.revealed ? <><strong>Đáp án: {result.expected}</strong>{result.alternatives.length ? <span>Cũng chấp nhận: {result.alternatives.join(' / ')}</span> : null}{result.explanation ? <span>{result.explanation}</span> : null}</>
          : result.correct && result.canonicalCorrect ? <strong>Chính xác.</strong>
            : result.correct ? <><strong>Đúng rồi.</strong><span>Câu này vẫn tính là chưa bắt được vì lần trả lời đầu chưa đúng — nhưng giờ tai bạn đã nghe ra.</span></>
              : <><strong>Chưa đúng.</strong><span>Đoạn chứa đáp án đang phát lặp lại. Nghe kỹ rồi sửa câu trả lời.</span></>}
      </div> : null}
      {inlineError ? <div className="lpr-next-inline-error" role="alert">{inlineError}</div> : null}

      <div className="lpr-next-actions">
        {!settled && !pendingCheck ? <button className="lpr-next-button" type="button" disabled={busy} onClick={checkAnswer}>Kiểm tra</button> : null}
        {pendingCheck ? <button className="lpr-next-button" type="button" disabled={busy} onClick={() => void sendCheck(pendingCheck)}>{pendingCheck.reveal ? 'Thử lấy đáp án lại' : 'Thử chấm lại đúng câu trả lời này'}</button> : null}
        {!settled && !pendingCheck && wrongTries >= 2 ? <button className="lpr-next-button is-secondary" type="button" disabled={busy} onClick={() => void sendCheck({ qNum: activeQuestion.qNum, answer: '', reveal: true })}>Xem đáp án</button> : null}
        {settled ? <button className="lpr-next-button" type="button" disabled={busy} onClick={next}>{index >= progress.length - 1 ? 'Xem tổng kết →' : 'Câu tiếp theo →'}</button> : null}
      </div>
    </section> : null}
  </main>;
}
