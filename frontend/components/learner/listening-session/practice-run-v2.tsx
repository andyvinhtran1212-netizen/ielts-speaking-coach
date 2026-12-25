'use client';

// v2 of /listening/practice-run (sheet BaiTapListening, blocks 1 and 4). The
// attempt, the checks and the submit belong to `usePracticeRun`, shared with
// the old page; this file draws them and keeps an answer not checked yet.
import { useCallback, useEffect, useRef, type ReactNode } from 'react';

import {
  CLOSED_ATTEMPT_COPY, CLOSED_ATTEMPT_TITLE, SUBMITTED_ELSEWHERE_TEXT, usePracticeRun, usePracticeRunTarget,
} from '@/app/(authed-listening-practice-run)/listening/practice-run/practice-run-player';
import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { cx } from '@/components/ui/cx';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { ProgressBar } from '@/components/ui/progress-bar';
import { TextField } from '@/components/ui/text-field';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';
import { isChoicePracticeQuestion } from '@/lib/listening-practice-run-model.mjs';

import { ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import { useFocusOnChange, VocabSection as Section } from '../vocabulary/vocab-section';
import shared from '../vocabulary/vocabulary-v2.module.css';
import own from './listening-session-v2.module.css';
import { SessionPlayer } from './session-player';
import { CambridgeLocked } from './session-states';
import { useKeptFocus } from './use-kept-focus';
import { useTypedDraft } from './use-typed-draft';

type Run = ReturnType<typeof usePracticeRun>;

const LIBRARY = '/listening/practice';
const TITLE = 'Luyện nhanh';
const LEDE = 'Mỗi câu chấm ngay sau khi trả lời. Nghe lại thoải mái; điểm chỉ tính câu trả lời đầu tiên.';
const BACK = { label: 'Về Luyện nhanh', href: LIBRARY };

function Frame({ title, testId, children }: { title: string; testId: string | null; children: ReactNode }) {
  return (
    <PracticeListFrame
      title={title}
      lede={LEDE}
      parents={[{ label: 'Listening', href: '/listening' }, ...(title === TITLE ? [] : [{ label: TITLE, href: LIBRARY }])]}
      path={`/listening/practice-run${testId ? `?id=${encodeURIComponent(testId)}` : ''}`}
    >
      {children}
    </PracticeListFrame>
  );
}

function Verdict({ result }: { result: any }) {
  if (result.revealed) {
    return (
      <>
        <p className={shared.text}>Đáp án: <strong lang="en">{result.expected}</strong></p>
        {result.alternatives.length ? <p className={shared.text}>Cũng chấp nhận: <span lang="en">{result.alternatives.join(' / ')}</span></p> : null}
        {result.explanation ? <p className={shared.text}>{result.explanation}</p> : null}
      </>
    );
  }
  if (!result.correct) {
    return <p className={shared.text}><strong>Chưa đúng.</strong> Đoạn chứa đáp án đang phát lặp lại. Nghe kỹ rồi sửa câu trả lời.</p>;
  }
  return result.canonicalCorrect
    ? <p className={shared.text}><strong>Đúng.</strong></p>
    : <p className={shared.text}><strong>Đúng rồi.</strong> Câu này vẫn tính là chưa đúng vì lần trả lời đầu chưa đúng, nhưng giờ bạn đã nghe ra.</p>;
}

function Question({ run, keep }: { run: Run; keep: (value: string) => void }) {
  const {
    test, index, activeQuestion: question, activeWindow, windowsUnavailable, looping, wholeClip, setWholeClip, verdicts,
    answer, setAnswer, result, settled, wrongTries, busy, inlineError, pendingCheck, audioRef, onAnswerKey, checkAnswer, sendCheck, next,
  } = run;
  const total = test.questions.length;
  const type = (value: string) => { setAnswer(value); keep(value); };
  const attach = useCallback((element: HTMLElement | null) => { audioRef.current = element; }, [audioRef]);
  const top = useFocusOnChange(String(index));
  const message = useKeptFocus<HTMLDivElement>(inlineError, 'message');
  const buttons = useKeptFocus<HTMLDivElement>(settled ? `settled:${index}` : wrongTries ? `missed:${index}:${wrongTries}` : '', 'button');
  // The next question: go on typing at once. The first one keeps the page's own focus.
  const typing = useRef(index);
  useEffect(() => {
    if (typing.current === index) return;
    typing.current = index;
    top.current?.querySelector<HTMLElement>('input[type="text"]')?.focus({ preventScroll: true });
  }, [index, top]);
  const locked = busy ? 'Đang chấm…' : settled ? 'Đã xong câu này.' : pendingCheck ? 'Câu trả lời này đang chờ chấm lại.' : undefined;
  const right = [...verdicts.values()].filter(Boolean).length;
  const prompt = `${question.qNum}. ${question.prompt || 'Chọn câu trả lời đúng.'}`;
  return (
    <div className={shared.sections}>
      {windowsUnavailable ? <Notice kind="info" live="status">Chưa tải được đoạn nghe theo câu. Bạn vẫn luyện được bằng cả bài nghe.</Notice> : null}
      <SessionPlayer
        attach={attach}
        src={test.audioUrl}
        refetchUrl={`/api/listening/tests/${encodeURIComponent(test.id)}`}
        durationHint={test.audioDuration ?? undefined}
        segment={wholeClip ? null : activeWindow}
        loop={looping}
        label={`Câu ${question.qNum}`}
        title={test.title}
        step={String(question.qNum)}
      />
      <div ref={top} tabIndex={-1} className={shared.swap}>
        <Section title={`Câu ${index + 1} trên ${total}`} note={question.instruction || undefined}>
          <ProgressBar label="Đã trả lời" value={verdicts.size} total={total} unit="câu" note={`${right} câu đúng ngay lần đầu`} />
          <div className={own.work}>
            {activeWindow ? (
              <p className={shared.actions}>
                <Button variant="secondary" size="sm" disabled={busy || Boolean(pendingCheck)} onClick={() => setWholeClip((value) => !value)}>
                  {wholeClip ? 'Nghe đoạn của câu này' : 'Nghe cả bài'}
                </Button>
              </p>
            ) : null}
            {isChoicePracticeQuestion(question) ? (
              <ChoiceGroup
                mode="single"
                name={`practice-q-${question.qNum}`}
                legend={prompt}
                hint={locked}
                options={question.options.map((option: any) => ({ value: option.letter, label: `${option.letter}. ${option.text}`, disabled: Boolean(locked) }))}
                value={answer}
                onChange={type}
              />
            ) : (
              <TextField
                {...EXAM_TEXT_INPUT_PROPS}
                label={prompt}
                lang="en"
                value={answer}
                hint={hasVietnameseLetters(answer) ? TELEX_WARNING_TEXT : undefined}
                readOnlyReason={locked}
                onChange={type}
                onKeyDown={onAnswerKey}
              />
            )}
            <div ref={message} tabIndex={-1} className={own.message}>
              {inlineError ? <Notice kind="error" live="alert">{inlineError}</Notice> : null}
            </div>
            <div role="status">
              {result ? (
                <div className={cx(shared.result, result.correct ? shared.right : shared.wrong)}><Verdict result={result} /></div>
              ) : null}
            </div>
            <div ref={buttons} className={shared.actions}>
              {pendingCheck ? (
                <Button disabled={busy} onClick={() => void sendCheck(pendingCheck)}>{busy ? 'Đang chấm…' : pendingCheck.reveal ? 'Lấy đáp án lại' : 'Chấm lại câu trả lời này'}</Button>
              ) : null}
              {!settled && !pendingCheck ? <Button disabled={busy} onClick={checkAnswer}>Kiểm tra</Button> : null}
              {!settled && !pendingCheck && wrongTries >= 2 ? (
                <Button variant="secondary" disabled={busy} onClick={() => void sendCheck({ qNum: question.qNum, answer: '', reveal: true })}>Xem đáp án</Button>
              ) : null}
              {settled ? <Button disabled={busy} onClick={next}>{index + 1 < total ? 'Câu tiếp theo' : 'Xem tổng kết'}</Button> : null}
            </div>
          </div>
        </Section>
      </div>
    </div>
  );
}

function Summary({ run }: { run: Run }) {
  const { summary, submittedElsewhere, nextPractice, restartPractice } = run;
  return (
    <div className={shared.sections}>
      {submittedElsewhere ? <Notice kind="info" live="status">{SUBMITTED_ELSEWHERE_TEXT}</Notice> : null}
      <Section title={`Đúng ${summary.score} trên ${summary.maxScore} câu ngay lần đầu`}>
        <p className={shared.text}>Điểm chỉ dùng câu trả lời đầu tiên. Những lần nghe lại giúp bạn luyện tai nghe, không thay kết quả này.</p>
        <ol className={own.rows} aria-label="Kết quả từng câu">
          {summary.perQuestion.map((row: any) => (
            <li key={row.qNum} className={own.short}>
              <span>Câu {row.qNum}</span>
              <strong>{row.correct ? 'Đúng' : 'Chưa đúng'}</strong>
              <span>Đáp án: <span lang="en">{row.expected}</span></span>
            </li>
          ))}
        </ol>
        <p className={shared.actions}>
          {nextPractice ? <Button href={nextPractice.href}>Bài kế: {nextPractice.title}</Button> : null}
          <Button variant="secondary" onClick={restartPractice}>Làm lại</Button>
          <Button variant="secondary" href={LIBRARY}>{BACK.label}</Button>
        </p>
      </Section>
    </div>
  );
}

function Closed({ run }: { run: Run }) {
  const copy = CLOSED_ATTEMPT_COPY[run.closedReason];
  return (
    <div className={shared.sections}>
      <Notice
        kind="warning"
        live="alert"
        title={`${CLOSED_ATTEMPT_TITLE}.`}
        action={<Button size="sm" onClick={run.restartPractice}>{copy.action}</Button>}
      >
        {copy.text}
      </Notice>
      <p className={shared.actions}><Button variant="secondary" href={LIBRARY}>{BACK.label}</Button></p>
    </div>
  );
}

function Stopped({ run }: { run: Run }) {
  const { phase, error, busy, submitRetrySafe, finish } = run;
  const canSubmit = phase === 'submit-retry';
  return (
    <div className={shared.sections}>
      <Notice
        kind={canSubmit ? 'warning' : 'error'}
        live="alert"
        title={canSubmit ? 'Bài chưa được nộp.' : 'Chưa tiếp tục được.'}
        action={canSubmit
          ? <Button size="sm" disabled={busy || !submitRetrySafe} onClick={() => void finish()}>{busy ? 'Đang nộp…' : 'Nộp lại'}</Button>
          : <Button variant="secondary" size="sm" onClick={() => window.location.reload()}>Kiểm tra lại</Button>}
      >
        {canSubmit ? 'Máy chủ xác nhận lượt làm vẫn đang mở. Bạn nộp lại được, hệ thống không tạo thêm lượt mới.' : error}
      </Notice>
      <p className={shared.actions}><Button variant="secondary" href={LIBRARY}>{BACK.label}</Button></p>
    </div>
  );
}

function RunPage({ accountId, testId }: { accountId: string; testId: string }) {
  const run = usePracticeRun({ accountId, testId });
  const { phase, cambridgeBlocked, test, summary, activeQuestion, attemptId, answer, setAnswer, settled } = run;
  // Here, not in the question: the run empties the box on every new question,
  // and the draft must be put back after that.
  const keep = useTypedDraft({
    key: phase === 'ready' && attemptId && activeQuestion ? `practice-run-draft:${accountId}:${attemptId}:${activeQuestion.qNum}` : null,
    done: settled,
    value: answer,
    restore: setAnswer,
  });
  const top = useFocusOnChange(phase === 'loading' ? null : phase);
  let content: ReactNode;
  if (phase === 'loading') content = <ListLoading title="Đang tải bài luyện" />;
  else if (phase === 'ready') content = activeQuestion ? <Question run={run} keep={keep} /> : null;
  else if (phase === 'summary' && summary) content = <Summary run={run} />;
  else if (phase === 'closed') content = <Closed run={run} />;
  else if (phase === 'error' && cambridgeBlocked) content = <CambridgeLocked back={BACK} />;
  else content = <Stopped run={run} />;
  return (
    <Frame title={test?.title || TITLE} testId={testId}>
      <div ref={top} tabIndex={-1} className={shared.swap}>{content}</div>
    </Frame>
  );
}

export function PracticeRunV2() {
  const { status, user, params } = usePracticeRunTarget();
  if (status !== 'signed-in' || !user?.id) return <Frame title={TITLE} testId={null}><ListLoading title="Đang mở bài luyện" /></Frame>;
  if (!params) {
    return (
      <Frame title={TITLE} testId={null}>
        <PageState kind="empty" label="Chưa có bài" title="Chưa chọn bài luyện" body="Chọn một bài trong Luyện nhanh." action={<Button href={LIBRARY}>Mở Luyện nhanh</Button>} />
      </Frame>
    );
  }
  return <RunPage key={`${user.id}:${params.testId}`} accountId={user.id} testId={params.testId} />;
}
