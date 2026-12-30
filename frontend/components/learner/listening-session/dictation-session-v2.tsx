'use client';

// v2 of /listening/dictation/session (sheet BaiTapListening, block 3). The
// attempt, grades, receipts and the retry run belong to
// `useListeningDictationSession`, shared with the old page; this file draws
// them and keeps a sentence that is typed but not checked yet.
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

import {
  cue, DICTATION_ARIA_KEYSHORTCUTS, dictationListenHint, dictationShortcutHint, learnerDictationPolicyLabel, MAX_RETRY_WRONG_ATTEMPTS, percentage,
  useListeningDictationSession,
} from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';
import { CORE_PLAYER_RETIRED_MESSAGE } from '@/components/core-player-retired-notice';
import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { cx } from '@/components/ui/cx';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { ProgressBar } from '@/components/ui/progress-bar';
import { StatCard, StatCardGrid } from '@/components/ui/stat-card';
import { TextArea } from '@/components/ui/text-area';
import { useAuth } from '@/lib/auth/auth-provider';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';
import { dictationBack, formatDictationTime, LEXICAL_DICTATION_POLICY, topDictationWords } from '@/lib/listening-dictation-controller.mjs';

import { ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import { useFocusOnChange, VocabSection as Section } from '../vocabulary/vocab-section';
import shared from '../vocabulary/vocabulary-v2.module.css';
import { DictationDiff, DiffLegend } from './dictation-diff';
import own from './listening-session-v2.module.css';
import { SessionPlayer } from './session-player';
import { CambridgeLocked, ClosedAttempt, learnerText } from './session-states';
import { useKeptFocus } from './use-kept-focus';
import { useTypedDraft } from './use-typed-draft';

type Session = ReturnType<typeof useListeningDictationSession>;

const PATH = '/listening/dictation/session';
const LISTENING = { label: 'Listening', href: '/listening' };
const MY_CLASS = { label: 'Lớp của tôi', href: '/course/assigned' };
// The lists dictation is opened from, by their page titles.
const LIST_TITLES = { full: 'Đề Listening đầy đủ', mini: 'Mini test Listening', drill: 'Luyện theo dạng câu hỏi' };
const FLAG_REASONS = [
  { value: 'audio_unclear', label: 'Khó nghe, tiếng không rõ' },
  { value: 'transcript_wrong', label: 'Câu gốc sai' },
  { value: 'timing_wrong', label: 'Cắt đoạn sai' },
];

const isRight = (result: { score: number | null } | null | undefined) => (result?.score ?? 0) >= 1;
const wordsRight = (result: any) => (result.correct_words == null || result.total_words == null
  ? 'Bản lưu không có số từ đúng'
  : `Đúng ${result.correct_words} trên ${result.total_words} từ`);

/** One sentence to hear, type and compare: the first run and the retry run look the same. */
function Sentence({ session, player, audio, title, count, note, progress, text, locked, graded, error, onType, onKeyDown, reference, extra, actions }: {
  session: Session;
  player: { index: number; timing: any; hints: readonly string[] };
  /** The retry run of a reopened report has its own recording address; otherwise the test's. */
  audio?: { audio_url: string; audio_duration_seconds: number };
  title: string;
  count?: string;
  note?: string;
  progress: { value: number; total: number; note: string };
  text: string;
  /** Why the box cannot be typed in now. */
  locked: string | undefined;
  graded: any;
  error: string;
  onType: (value: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  reference: string | null | undefined;
  extra?: ReactNode;
  actions: ReactNode;
}) {
  const { bundle, section, isMac, attachAudio, params, classItem, retryAudioRefetchUrl } = session;
  const recording = audio ?? bundle;
  const field = useRef<HTMLDivElement>(null);
  // The next sentence, or the same one again: go on typing at once.
  const step = `${player.index}:${Boolean(graded)}`;
  const typing = useRef(step);
  useEffect(() => {
    if (typing.current === step) return;
    typing.current = step;
    if (!graded) field.current?.querySelector('textarea')?.focus();
  }, [graded, step]);
  const message = useKeptFocus<HTMLDivElement>(error, 'message');
  const buttons = useKeptFocus<HTMLDivElement>(graded ? step : '', 'button');
  const listening = player.timing
    ? 'Bài nghe tự lặp đúng đoạn của câu này.'
    : dictationListenHint(false, player.index, section.cue_start);
  // Without its own clip a sentence is found by the one just before it, which has always been graded already.
  const previous = !player.timing && player.index > 0 ? section.sentences[player.index - 1] : null;
  return (
    <>
      <SessionPlayer
        attach={attachAudio as (element: HTMLElement | null) => void}
        src={recording.audio_url}
        refetchUrl={(audio && retryAudioRefetchUrl) || `/api/listening/tests/${encodeURIComponent(params?.testId || bundle.id)}/dictation${classItem ? `?class_item=${encodeURIComponent(classItem)}` : ''}`}
        durationHint={recording.audio_duration_seconds}
        segment={player.timing}
        loop={Boolean(player.timing)}
        label={`Câu ${player.index + 1}`}
        title={section.title}
        step={String(player.index)}
      />
      <Section title={title} count={count} note={note}>
        <ProgressBar label="Đã làm" value={progress.value} total={progress.total} unit="câu" note={progress.note} />
        <div className={own.work}>
          <p className={shared.note}>{listening}</p>
          {previous ? <p className={shared.text}>Câu cần chép nằm ngay sau câu {player.index}: <q lang="en">{previous}</q></p> : null}
          {player.hints.length ? <p className={shared.text}>Tên riêng trong câu: <strong lang="en">{player.hints.join(', ')}</strong></p> : null}
          <div ref={field}>
            <TextArea
              {...EXAM_TEXT_INPUT_PROPS}
              label={`Gõ lại câu ${player.index + 1}`}
              lang="en"
              rows={3}
              value={text}
              aria-keyshortcuts={DICTATION_ARIA_KEYSHORTCUTS}
              hint={hasVietnameseLetters(text) ? TELEX_WARNING_TEXT : dictationShortcutHint(Boolean(player.timing), isMac)}
              readOnlyReason={locked}
              onChange={onType}
              onKeyDown={onKeyDown}
            />
          </div>
          <div ref={message} tabIndex={-1} className={own.message}>
            {error ? <Notice kind="error" live="alert">{learnerText(error)}</Notice> : null}
          </div>
          <div role="status">
            {graded ? (
              <div className={cx(shared.result, isRight(graded) ? shared.right : shared.wrong)}>
                <p className={shared.text}><strong>{wordsRight(graded)}.</strong></p>
                <DictationDiff grade={graded} reference={reference} />
                {isRight(graded) ? null : <DiffLegend grades={[graded]} />}
              </div>
            ) : null}
          </div>
          {extra}
          <div ref={buttons} className={shared.actions}>{actions}</div>
        </div>
      </Section>
    </>
  );
}

function Work({ session, accountId }: { session: Session; accountId: string }) {
  const {
    attempt, bundle, section, sentenceIndex, results, answer, setAnswer, setInlineError, inlineError, grading, currentResult,
    timing, hints, policyVersion, grade, resetCurrent, advance, onAnswerKey, openPicker,
  } = session;
  const total = section.sentences.length;
  const right = results.filter(isRight).length;
  const keep = useTypedDraft({
    key: attempt ? `dictation-draft:${accountId}:${attempt.attempt_id}:${sentenceIndex}` : null,
    done: Boolean(currentResult),
    value: answer,
    restore: setAnswer,
  });
  return (
    <div className={shared.sections}>
      <Sentence
        session={session}
        player={{ index: sentenceIndex, timing, hints }}
        title={`Câu ${sentenceIndex + 1} trên ${total}`}
        note={policyVersion === LEXICAL_DICTATION_POLICY ? `${learnerDictationPolicyLabel(policyVersion)}.` : undefined}
        progress={{ value: results.filter(Boolean).length, total, note: `${right} câu đúng hoàn toàn` }}
        text={answer}
        locked={grading ? 'Đang chấm…' : currentResult ? 'Đã chấm câu này.' : undefined}
        graded={currentResult}
        error={inlineError}
        onType={(value) => { setAnswer(value); setInlineError(''); keep(value); }}
        onKeyDown={onAnswerKey}
        reference={section.sentences[sentenceIndex]}
        actions={currentResult ? (
          <>
            <Button onClick={advance}>{sentenceIndex + 1 < total ? 'Câu tiếp theo' : 'Xem tổng kết'}</Button>
            <Button variant="secondary" onClick={resetCurrent}>Gõ lại câu này</Button>
          </>
        ) : <Button disabled={grading} onClick={() => void grade()}>{grading ? 'Đang chấm…' : 'Kiểm tra câu này'}</Button>}
      />
      {bundle.sections.length > 1 ? (
        <p className={shared.actions}><Button variant="secondary" onClick={openPicker}>Chọn phần khác</Button></p>
      ) : null}
    </div>
  );
}

function Retry({ session }: { session: Session }) {
  const {
    section, retryWrong, setRetryWrong, retryActiveIdx, retryTiming, retryHints, retryResult, retryAttemptsExhausted, retryShowResult,
    handleTextareaKeyDown, gradeRetryWrong, resetRetryWrongCurrent, advanceRetryWrong, exitRetryWrong, retryAudio,
  } = session;
  if (!retryWrong || retryActiveIdx == null) return null;
  const total = retryWrong.queue.length;
  const closed = retryShowResult || retryAttemptsExhausted;
  const right = retryWrong.queue.filter((index) => isRight(retryWrong.latestGrades[index])).length;
  return (
    <div className={shared.sections}>
      <Sentence
        session={session}
        player={{ index: retryActiveIdx, timing: retryTiming, hints: retryHints }}
        audio={retryAudio}
        title={`Luyện lại câu ${retryActiveIdx + 1}`}
        count={`${retryWrong.cursor + 1} trên ${total} câu sai`}
        note="Điểm đã nộp giữ nguyên."
        progress={{ value: retryWrong.queue.filter((index) => retryWrong.latestGrades[index]).length, total, note: `${right} câu nay đã đúng` }}
        text={retryWrong.answer}
        locked={retryWrong.grading ? 'Đang chấm…' : closed ? 'Đã chấm câu này.' : undefined}
        graded={retryShowResult ? retryResult : null}
        error={retryWrong.error}
        onType={(value) => setRetryWrong((before) => (before ? { ...before, answer: value, error: '' } : before))}
        onKeyDown={(event) => handleTextareaKeyDown(event, Boolean(retryTiming), () => {
          if (closed) advanceRetryWrong(); else void gradeRetryWrong();
        })}
        reference={section.sentences[retryActiveIdx]}
        extra={retryAttemptsExhausted && !isRight(retryResult) ? (
          <Notice kind="info" live="status">Bạn đã thử câu này {MAX_RETRY_WRONG_ATTEMPTS} lần. Hãy sang câu tiếp theo.</Notice>
        ) : null}
        actions={(
          <>
            {closed ? <Button onClick={advanceRetryWrong}>{retryWrong.cursor + 1 < total ? 'Câu tiếp theo' : 'Xem kết quả luyện lại'}</Button> : null}
            {retryShowResult && !retryAttemptsExhausted ? <Button variant="secondary" onClick={resetRetryWrongCurrent}>Gõ lại câu này</Button> : null}
            {closed ? null : <Button disabled={retryWrong.grading} onClick={() => void gradeRetryWrong()}>{retryWrong.grading ? 'Đang chấm…' : 'Kiểm tra câu này'}</Button>}
            <Button variant="secondary" onClick={exitRetryWrong}>Về tổng kết</Button>
          </>
        )}
      />
    </div>
  );
}

function RetryDone({ session }: { session: Session }) {
  const { retryWrong, retryPassedCount, retryStillWrong, startRetryWrong, exitRetryWrong } = session;
  const left = retryStillWrong.length;
  return (
    <div className={shared.sections}>
      <Section title={`Lần này đúng hoàn toàn ${retryPassedCount} trên ${retryWrong?.queue.length ?? 0} câu`}>
        <p className={shared.note}>Điểm đã nộp giữ nguyên.</p>
        <p className={shared.actions}>
          {left ? <Button onClick={() => startRetryWrong(retryStillWrong)}>Luyện lại {left} câu còn sai</Button> : null}
          <Button variant={left ? 'secondary' : 'primary'} onClick={exitRetryWrong}>Về tổng kết</Button>
        </p>
      </Section>
    </div>
  );
}

function Picker({ session }: { session: Session }) {
  const { bundle, openSection } = session;
  return (
    <div className={shared.sections}>
      <Section title="Chọn phần" note="Mỗi phần được lưu thành một phiên riêng.">
        <ul className={own.sections}>
          {bundle.sections.map((item: any) => {
            const done = Boolean(bundle.completed_sections?.[item.section_num]);
            return (
              <li key={item.section_num} className={own.pick}>
                <div>
                  <h3 className={own.pickName}>{item.title}</h3>
                  <p className={shared.note}>
                    {[`${item.sentences.length} câu`, item.cue_start != null ? `từ ${cue(item.cue_start)}` : null, done ? 'Đã nộp' : null].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <Button variant="secondary" aria-label={`${done ? 'Xem kết quả' : 'Làm phần này'}: ${item.title}`} onClick={() => openSection(item)}>
                  {done ? 'Xem kết quả' : 'Làm phần này'}
                </Button>
              </li>
            );
          })}
        </ul>
      </Section>
    </div>
  );
}

function SaveState({ session }: { session: Session }) {
  const { saveState, error, resendPending } = session;
  const top = useKeptFocus<HTMLDivElement>(saveState, 'message');
  return (
    <div ref={top} tabIndex={-1} className={shared.swap}>
      {saveState === 'pending' ? (
        <Notice kind="error" live="alert" action={<Button variant="secondary" size="sm" onClick={resendPending}>Gửi lại và xác nhận</Button>}>
          {error || 'Kết quả chưa được xác nhận. Kết quả vẫn được giữ trên máy này. Bạn có thể gửi lại, hệ thống không tính hai lần.'}
        </Notice>
      ) : <p role="status" className={shared.note}>{saveState === 'saved' ? 'Đã lưu. Mở lại vẫn thấy đúng kết quả này.' : 'Đang lưu kết quả…'}</p>}
    </div>
  );
}

function Summary({ session }: { session: Session }) {
  const {
    section, results, report, visibleReport, opCounts, params, bundle, classItem, assignedDictationPath, saveState,
    canRestartSection, restartSection, openPicker, canRetryWrong, wrongSentenceIndices, startRetryWrong, flagContext, flagged, openFlag, otherSectionsHref,
  } = session;
  const back = dictationBack(params ?? {});
  const of = (total: unknown) => (total == null ? undefined : `trên ${total}`);
  const missed = topDictationWords(visibleReport?.error_trends?.missed);
  const mistakes = [['Thiếu', opCounts.miss], ['Sai', opCounts.wrong], ['Thừa', opCounts.extra]]
    .map(([name, count]) => `${name} ${count ?? 'chưa rõ'}`).join(' · ');
  return (
    <div className={shared.sections}>
      <Section title={`Tổng kết: ${section.title}`}>
        <SaveState session={session} />
        <StatCardGrid>
          <StatCard label="Câu đúng hoàn toàn" value={visibleReport?.correct_count ?? 'Chưa có'} of={of(visibleReport?.total_sentences)} />
          <StatCard label="Từ đúng" value={visibleReport?.correct_words ?? 'Chưa có'} of={of(visibleReport?.total_words)} />
          <StatCard label="Thời gian" value={formatDictationTime(visibleReport?.total_time_seconds)} />
        </StatCardGrid>
        {visibleReport?.accuracy == null ? null : <p className={shared.text}>Trung bình mỗi câu bạn gõ đúng {percentage(visibleReport.accuracy)} số từ.</p>}
        <p className={shared.text}>Lỗi theo từ: {mistakes}.</p>
        {missed.length ? (
          <p className={shared.text}>Từ hay thiếu: <span lang="en">{missed.map((item: any) => `${item.word} (${item.count})`).join(', ')}</span></p>
        ) : null}
        <p className={shared.actions}>
          {canRetryWrong ? <Button onClick={() => startRetryWrong(wrongSentenceIndices)}>Luyện lại {wrongSentenceIndices.length} câu còn sai</Button> : null}
          {classItem ? null : (
            <>
              <Button variant="secondary" disabled={!canRestartSection || (!params?.testId && !report?.test_id)} onClick={restartSection}>Làm lại phần này</Button>
              {bundle.sections.length > 1 ? <Button variant="secondary" onClick={openPicker}>Chọn phần khác</Button>
                : otherSectionsHref ? <Button variant="secondary" href={otherSectionsHref}>Chọn phần khác</Button> : null}
              <Button variant="secondary" href={back.href}>{back.short}</Button>
            </>
          )}
          {assignedDictationPath && saveState === 'saved' ? (
            <>
              <Button variant="secondary" href={assignedDictationPath}>Xem các phần chép chính tả</Button>
              <Button variant="secondary" href={MY_CLASS.href}>Về lớp của tôi</Button>
            </>
          ) : null}
        </p>
      </Section>
      <Section title="Đối chiếu từng câu" count={`${section.sentences.length} câu`}>
        <DiffLegend grades={results} />
        <ol className={own.rows}>
          {section.sentences.map((sentence: string | null, index: number) => {
            const result = results[index] as any;
            return (
              <li key={index} className={own.row}>
                <div className={own.rowHead}>
                  <p className={shared.text}>
                    <strong>Câu {index + 1}</strong> · {result ? wordsRight(result) : params?.sessionId ? 'Bản lưu không có câu này' : 'Đang lấy lại từ máy chủ'}
                  </p>
                  {flagContext(index) ? (
                    <Button variant="secondary" size="sm" disabled={flagged.has(index)} aria-label={`${flagged.has(index) ? 'Đã báo lỗi' : 'Báo lỗi'} câu ${index + 1}`} onClick={() => openFlag(index)}>
                      {flagged.has(index) ? 'Đã báo lỗi' : 'Báo lỗi'}
                    </Button>
                  ) : null}
                </div>
                {result ? <DictationDiff grade={result} reference={sentence} /> : null}
              </li>
            );
          })}
        </ol>
      </Section>
      <FlagDialog session={session} />
    </div>
  );
}

function FlagDialog({ session }: { session: Session }) {
  const { flagIndex, setFlagIndex, flagCategory, setFlagCategory, flagNote, setFlagNote, flagError, flagging, flagContext, submitFlag } = session;
  const close = () => setFlagIndex(null);
  const message = useKeptFocus<HTMLDivElement>(flagError, 'message');
  return (
    <Dialog
      open={flagIndex !== null}
      onClose={close}
      size="md"
      busy={flagging}
      title={`Báo lỗi câu ${(flagIndex ?? 0) + 1}`}
      actions={(
        <>
          <Button variant="secondary" disabled={flagging} onClick={close}>Đóng</Button>
          <Button disabled={flagging} onClick={() => void submitFlag()}>{flagging ? 'Đang gửi…' : 'Gửi báo lỗi'}</Button>
        </>
      )}
    >
      <div className={shared.dialogForm}>
        <p className={shared.text}>Câu gốc: <span lang="en">{flagIndex === null ? '' : flagContext(flagIndex)?.reference}</span></p>
        <ChoiceGroup mode="single" legend="Lỗi ở đâu?" options={FLAG_REASONS} value={flagCategory} onChange={setFlagCategory} />
        <TextArea label="Mô tả thêm" rows={3} value={flagNote} onChange={setFlagNote} />
        <div ref={message} tabIndex={-1} className={own.message}>
          {flagError ? <Notice kind="error" live="alert">{learnerText(flagError)}</Notice> : null}
        </div>
      </div>
    </Dialog>
  );
}

function body(session: Session, accountId: string): ReactNode {
  const { phase, section, retryWrong } = session;
  if (phase === 'picker') return <Picker session={session} />;
  if (!section) return null;
  if (phase === 'ready') return <Work session={session} accountId={accountId} />;
  if (retryWrong?.stage === 'active') return <Retry session={session} />;
  if (retryWrong?.stage === 'done') return <RetryDone session={session} />;
  return <Summary session={session} />;
}

export function DictationSessionV2() {
  const session = useListeningDictationSession();
  const { user } = useAuth();
  const query = useSearchParams()?.toString() || '';
  const { phase, retiredAttempt, cambridgeBlocked, classItem, bundle, error, params, retryBoot, retryWrong } = session;
  const { href, short } = dictationBack(params ?? {});
  const back = { label: short, href };
  const list = params?.from ? [{ label: LIST_TITLES[params.from as keyof typeof LIST_TITLES], href }] : [];
  const open = phase === 'loading' || phase === 'error' ? null : phase === 'complete' ? `complete:${retryWrong?.stage ?? 'summary'}` : phase;
  const top = useFocusOnChange(open);
  return (
    <PracticeListFrame
      title={bundle?.title || 'Chép chính tả'}
      lede="Chép chính tả: nghe từng câu, gõ lại rồi đối chiếu từng từ. Nghe lại bao nhiêu lần cũng được."
      {...(classItem ? { section: MY_CLASS } : {})}
      parents={classItem ? [] : [LISTENING, ...list]}
      path={`${PATH}${query ? `?${query}` : ''}`}
    >
      {retiredAttempt ? <ClosedAttempt back={back}>{CORE_PLAYER_RETIRED_MESSAGE}</ClosedAttempt> : null}
      {!retiredAttempt && phase === 'loading' ? <ListLoading title="Đang tải bài chép chính tả" /> : null}
      {!retiredAttempt && phase === 'error' ? (
        cambridgeBlocked ? <CambridgeLocked back={back} /> : (
          <div className={shared.sections}>
            <Notice kind="error" live="alert" title="Chưa mở được bài." action={<Button variant="secondary" size="sm" onClick={retryBoot}>Thử lại</Button>}>{learnerText(error)}</Notice>
            <p className={shared.actions}><Button variant="secondary" href={back.href}>{back.label}</Button></p>
          </div>
        )
      ) : null}
      {!retiredAttempt && open !== null ? (
        <div ref={top} tabIndex={-1} className={shared.swap}>{body(session, user?.id || '')}</div>
      ) : null}
    </PracticeListFrame>
  );
}
