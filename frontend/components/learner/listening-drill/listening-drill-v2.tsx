'use client';

// v2 of the four single-recording exercises (sheets BaiTapListening and
// BaiTapKhachQuan): one frame, one player and one set of states; only the
// question area differs. Loading, saving and grading come from the same hooks
// as the old pages.
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import {
  FeedbackBridge, LETTERS, MODE_COPY, TF_LABELS, useStandaloneExercise, useStandaloneTarget, type Mode,
} from '@/app/(authed-listening)/listening/(standalone-exercises)/_components/listening-standalone-workspace';
import { useStandaloneDictation } from '@/app/(authed-listening)/listening/(standalone-exercises)/dictation/listening-standalone-dictation';
import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { cx } from '@/components/ui/cx';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { ProgressBar } from '@/components/ui/progress-bar';
import { Tabs } from '@/components/ui/tabs';
import { TextArea } from '@/components/ui/text-area';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';

import { ListLoading, PracticeListFrame } from '../practice-list/practice-list';
import { useFocusOnChange, VocabSection as Section } from '../vocabulary/vocab-section';
import shared from '../vocabulary/vocabulary-v2.module.css';
import styles from './listening-drill-v2.module.css';

export type ListeningDrillPage = 'dictation' | 'gist' | 'tf' | 'mcq';

const BROWSE = '/listening/browse';
const PARENTS = [{ label: 'Listening', href: '/listening' }, { label: 'Kho bài nghe', href: BROWSE }];
const DICTATION_COPY = {
  title: 'Chép chính tả',
  subtitle: 'Nghe từng đoạn ngắn, gõ lại câu bạn nghe được rồi đối chiếu. Lần đầu tính điểm chính thức; làm thêm không thay điểm đã lưu.',
  empty: 'Bài này chưa được phân câu.',
};
const MODES: Record<Exclude<ListeningDrillPage, 'dictation'>, Mode> = { gist: 'gist', tf: 'true_false', mcq: 'mcq' };

type Exercise = ReturnType<typeof useStandaloneExercise>;
type Dictation = ReturnType<typeof useStandaloneDictation>;
type Target = { accountKey: string | null; contentId: string | null };

const submitOnShortcut = (run: () => void) => (event: React.KeyboardEvent) => {
  if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return;
  event.preventDefault();
  run();
};

/** What the page shows until there is an exercise to do; null once there is. */
function waitingState({ phase, loadMessage, cambridgeBlocked, reload }: Exercise | Dictation, empty: string): ReactNode {
  switch (phase) {
    case 'loading':
      return <ListLoading title="Đang tải bài luyện" />;
    case 'missing-content':
      return (
        <PageState
          kind="empty"
          label="Chưa có bài"
          title="Chưa chọn bài nghe"
          body="Chọn một bài và dạng luyện trong Kho bài nghe."
          action={<Button href={BROWSE}>Mở Kho bài nghe</Button>}
        />
      );
    case 'empty':
      return (
        <PageState
          kind="empty"
          label="Chưa có bài"
          title={empty}
          body="Bài nghe này có thể có dạng luyện khác."
          action={<Button variant="secondary" href={BROWSE}>Chọn bài khác</Button>}
        />
      );
    case 'error':
      if (cambridgeBlocked) {
        return (
          <PageState
            kind="locked"
            label="Chưa mở"
            title="Đề này chưa mở cho bạn"
            body="Đề Cambridge chỉ dành cho học viên đang thuộc lớp. Bạn vẫn xem lại được các bài đã làm."
            action={<Button variant="secondary" href={BROWSE}>Chọn bài khác</Button>}
          />
        );
      }
      return (
        <div className={shared.sections}>
          <Notice
            kind="error"
            live="alert"
            action={<Button variant="secondary" size="sm" onClick={reload}>Thử lại</Button>}
          >
            {loadMessage || 'Không tải được bài nghe. Vui lòng thử lại.'}
          </Notice>
          <p className={shared.actions}><Button variant="secondary" href={BROWSE}>Quay lại Kho bài nghe</Button></p>
        </div>
      );
    default:
      return null;
  }
}

/** The recording, on top of the questions while they scroll. Mount it with a
 *  `key` per clip. */
function Player({ audioRef, content, label, listenCount, segment }: {
  audioRef: RefObject<HTMLElement | null>;
  content: { id: string; title: string; audioUrl: string; durationSeconds: number };
  label: string;
  listenCount: number;
  segment?: { start: number; end: number };
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const player = audioRef.current;
    if (!player) return undefined;
    const onError = () => setFailed(true);
    const onPlay = () => setFailed(false);
    player.addEventListener('av-audio-error', onError);
    player.addEventListener('av-audio-play', onPlay);
    return () => {
      player.removeEventListener('av-audio-error', onError);
      player.removeEventListener('av-audio-play', onPlay);
    };
  }, [audioRef]);
  // Setting the same address again makes the player load it from the start.
  const reload = () => {
    setFailed(false);
    audioRef.current?.setAttribute('src', content.audioUrl);
  };
  return (
    <>
      <section aria-label={label} className={styles.player}>
        <p className={styles.playerHead}>
          <span>{label} · <span lang="en" className={styles.playerTitle}>{content.title}</span></span>
          <span className={styles.playerCount}>Đã nghe {listenCount} lần</span>
        </p>
        <audio-player
          ref={(node) => { audioRef.current = node; }}
          src={content.audioUrl}
          duration-hint={content.durationSeconds}
          {...(segment ? { 'segment-start': segment.start, 'segment-end': segment.end, 'auto-loop': 'true' } : {})}
          refetch-url={`/api/listening/content/${encodeURIComponent(content.id)}`}
        />
      </section>
      {/* Outside the sticky player: with the phone keyboard open it would cover the answer. */}
      {failed ? (
        <Notice
          kind="error"
          live="alert"
          title="Chưa phát được bài nghe."
          action={<Button variant="secondary" size="sm" onClick={reload}>Tải lại bài nghe</Button>}
        >
          Câu trả lời bạn đã nhập vẫn còn.
        </Notice>
      ) : null}
    </>
  );
}

function ReportProblem({ contentId }: { contentId: string }) {
  const host = useRef<HTMLDivElement>(null);
  return (
    <div ref={host} className={styles.report}>
      <FeedbackBridge hostRef={host} contentId={contentId} />
    </div>
  );
}

const officialNote = (firstAttempt: boolean) => (firstAttempt
  ? 'Lần đầu: đã ghi điểm chính thức.'
  : 'Lần làm thêm: điểm chính thức giữ ở lần đầu.');

/* ── Nghe ý chính, Đúng / Sai, Trắc nghiệm ─────────────────────────────── */

function questionsOf(mode: Mode, exercise: any): { idx: number; text: string; options: { value: string; label: string; answer: string | number }[] }[] {
  if (mode === 'true_false') {
    const options = Object.entries(TF_LABELS).map(([value, label]) => ({ value, label, answer: value }));
    return exercise.statements.map((item: any) => ({ idx: item.idx, text: item.text, options }));
  }
  return exercise.questions.map((item: any) => ({
    idx: item.idx,
    text: item.stem,
    options: item.options.map((option: string, index: number) => ({ value: String(index), label: `${LETTERS[index]}. ${option}`, answer: index })),
  }));
}

function chosenWord(mode: Mode, detail: any): string {
  if (mode === 'true_false') return detail.actual || '(trống)';
  return detail.actualIdx === null ? '(trống)' : LETTERS[detail.actualIdx];
}

function Questions({ mode, drill }: { mode: Mode; drill: Exercise }) {
  const { bundle, answers, result, busy } = drill;
  const details = new Map<number, any>((result?.details || []).map((detail: any) => [detail.idx, detail]));
  return (
    <ol className={shared.tasks}>
      {questionsOf(mode, bundle.exercise).map((question, index) => {
        const detail = details.get(question.idx);
        const value = answers[index];
        return (
          <li key={question.idx} className={shared.task}>
            <ChoiceGroup
              mode="single"
              name={`${mode}-${question.idx}`}
              legend={`${index + 1}. ${question.text}`}
              options={question.options.map((option) => ({ value: option.value, label: option.label, disabled: busy || Boolean(result) }))}
              value={value === null || value === undefined ? '' : String(value)}
              onChange={(picked) => {
                const option = question.options.find((item) => item.value === picked);
                if (option) drill.answerItem(index, option.answer);
              }}
            />
            {detail ? (
              <div className={cx(shared.result, detail.isCorrect ? shared.right : shared.wrong)}>
                <p className={shared.text}><strong>{detail.isCorrect ? 'Đúng.' : 'Sai.'}</strong> Bạn chọn {chosenWord(mode, detail)}.</p>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function GistAnswer({ drill }: { drill: Exercise }) {
  const { gistAnswer, busy, result } = drill;
  return (
    <TextArea
      {...EXAM_TEXT_INPUT_PROPS}
      label="Tóm tắt của bạn"
      lang="en"
      rows={5}
      value={gistAnswer}
      hint={hasVietnameseLetters(gistAnswer) ? TELEX_WARNING_TEXT : 'Viết 2–4 câu tiếng Anh.'}
      readOnlyReason={busy ? 'Đang chấm…' : result ? 'Đã chấm lượt này. Bấm Thử lại để sửa và gửi một lượt làm thêm.' : undefined}
      onChange={drill.setGistAnswer}
      onKeyDown={submitOnShortcut(() => void drill.submit())}
    />
  );
}

function ExerciseResult({ mode, result }: { mode: Mode; result: any }) {
  if (mode !== 'gist') {
    return (
      <>
        <p className={shared.text}><strong>{`Đúng ${result.correct} trên ${result.total} câu.`}</strong></p>
        <p className={shared.note}>{officialNote(result.firstAttempt)}</p>
      </>
    );
  }
  return (
    <>
      <p className={shared.text}><strong>{`${result.score} trên 100 điểm.`}</strong>{result.aiUsed ? '' : ' Lượt này chấm theo từ khoá.'}</p>
      <p className={shared.text}>{result.feedback}</p>
      <p className={shared.text}>
        {result.keywordMatches.length
          ? <>Từ khoá bạn đã nhắc tới: <span lang="en">{result.keywordMatches.join(', ')}</span>.</>
          : 'Bài chưa nhắc tới từ khoá nào.'}
      </p>
      <p className={shared.note}>{officialNote(result.firstAttempt)}</p>
    </>
  );
}

function ExerciseBody({ mode, drill }: { mode: Mode; drill: Exercise }) {
  const { bundle, busy, result, submitError } = drill;
  // "Thử lại" removes its own button: send focus back to the first question.
  const [run, setRun] = useState(0);
  const top = useFocusOnChange(String(run));
  const gist = mode === 'gist';
  return (
    <div className={shared.sections}>
      <Player audioRef={drill.audioRef} content={bundle.content} label="Bài nghe" listenCount={drill.listenCount} />
      <div ref={top} tabIndex={-1} className={shared.swap}>
        <Section title={gist ? 'Ý chính của bài' : 'Câu hỏi'} count={gist ? undefined : `${drill.answers.length} câu`}>
          {gist ? <p className={styles.prompt} lang="en">{bundle.exercise.prompt}</p> : null}
          {gist ? <GistAnswer drill={drill} /> : <Questions mode={mode} drill={drill} />}
          {submitError ? <Notice kind="error" live="alert">{submitError}</Notice> : null}
          <div role="status">
            {result ? (
              <div className={cx(shared.result, result.isCorrect && shared.right)}><ExerciseResult mode={mode} result={result} /></div>
            ) : null}
          </div>
          <p className={shared.actions}>
            {result ? (
              <>
                <Button onClick={() => { drill.reset(); setRun((count) => count + 1); }}>Thử lại</Button>
                <Button variant="secondary" href={BROWSE}>Chọn bài khác</Button>
              </>
            ) : <Button disabled={busy} onClick={() => void drill.submit()}>{busy ? 'Đang chấm…' : 'Kiểm tra'}</Button>}
          </p>
        </Section>
      </div>
      <ReportProblem contentId={bundle.content.id} />
    </div>
  );
}

function ExerciseDrill({ mode, ...target }: Target & { mode: Mode }) {
  const drill = useStandaloneExercise({ ...target, mode });
  return waitingState(drill, MODE_COPY[mode].empty) ?? (drill.bundle ? <ExerciseBody mode={mode} drill={drill} /> : null);
}

/* ── Chép chính tả ─────────────────────────────────────────────────────── */

const DIFF_WORDS: Record<string, string> = { miss: 'thiếu', wrong: 'sai', extra: 'thừa' };

/** The learner's sentence against the recording. Every mark also says its kind. */
function Diff({ diff }: { diff: readonly any[] }) {
  return (
    <p className={styles.diff} lang="en">
      {diff.map((part, index) => (
        <span key={`${index}:${part.op}`} className={styles[part.op]}>
          {DIFF_WORDS[part.op] ? <span lang="vi" className={shared.hidden}>{`(${DIFF_WORDS[part.op]}) `}</span> : null}
          {part.op === 'wrong' || part.op === 'extra' ? <del>{part.actual}</del> : null}
          {part.op === 'match' ? part.actual : null}
          {part.op === 'wrong' || part.op === 'miss' ? <strong>{part.expected}</strong> : null}
          {' '}
        </span>
      ))}
    </p>
  );
}

const DiffLegend = () => (
  <p className={shared.note}>Chữ gạch ngang là từ bạn gõ sai hoặc thừa. Khung liền là từ đúng thay cho từ sai. Khung đứt là từ bạn bỏ sót.</p>
);

const wordsRight = (result: any) => `Đúng ${result.correctWords} trên ${result.totalWords} từ`;

function Sentence({ drill }: { drill: Dictation }) {
  const { bundle, segment, segmentIndex, results, answer, busy, resultVisible, currentResult, submitError } = drill;
  const total = bundle.exercise.segments.length;
  const last = segmentIndex + 1 >= total;
  const field = useRef<HTMLDivElement>(null);
  // The next sentence, or the same one again: go on typing at once.
  const typing = useRef(`${segmentIndex}:${resultVisible}`);
  useEffect(() => {
    const now = `${segmentIndex}:${resultVisible}`;
    if (typing.current === now) return;
    typing.current = now;
    if (!resultVisible) field.current?.querySelector('textarea')?.focus();
  }, [resultVisible, segmentIndex]);
  const right = results.filter((result) => result?.isCorrect).length;
  return (
    <div className={shared.sections}>
      <Player
        key={`${bundle.content.id}:${segment.idx}`}
        audioRef={drill.audioRef}
        content={bundle.content}
        label={`Câu ${segmentIndex + 1}`}
        listenCount={drill.listenCount}
        segment={segment}
      />
      <Section title={`Câu ${segmentIndex + 1} trên ${total}`} note={drill.metadata.join(' · ') || undefined}>
        <ProgressBar
          label="Đã làm"
          value={results.filter(Boolean).length}
          total={total}
          unit="câu"
          note={`${right} câu đúng hoàn toàn`}
        />
        <div ref={field}>
          <TextArea
            {...EXAM_TEXT_INPUT_PROPS}
            label="Gõ lại câu bạn vừa nghe"
            lang="en"
            rows={3}
            value={answer}
            hint={hasVietnameseLetters(answer) ? TELEX_WARNING_TEXT : 'Nghe lại bao nhiêu lần cũng được.'}
            readOnlyReason={busy ? 'Đang chấm…' : resultVisible ? 'Đã chấm câu này.' : undefined}
            onChange={drill.setAnswer}
            onKeyDown={submitOnShortcut(() => { if (resultVisible) drill.advance(); else void drill.submit(); })}
          />
        </div>
        {submitError ? <Notice kind="error" live="alert">{submitError}</Notice> : null}
        <div role="status">
          {resultVisible && currentResult ? (
            <div className={cx(shared.result, currentResult.isCorrect ? shared.right : shared.wrong)}>
              <p className={shared.text}><strong>{wordsRight(currentResult)}.</strong></p>
              <Diff diff={currentResult.diff} />
              {currentResult.isCorrect ? null : <DiffLegend />}
              <p className={shared.note}>{officialNote(currentResult.firstAttempt)}</p>
            </div>
          ) : null}
        </div>
        <p className={shared.actions}>
          {resultVisible ? (
            <>
              <Button onClick={drill.advance}>{last ? 'Xem kết quả' : 'Câu tiếp theo'}</Button>
              <Button variant="secondary" onClick={drill.tryAgain}>Gõ lại câu này</Button>
            </>
          ) : <Button disabled={busy} onClick={() => void drill.submit()}>{busy ? 'Đang chấm…' : 'Kiểm tra câu này'}</Button>}
        </p>
      </Section>
      <ReportProblem contentId={bundle.content.id} />
    </div>
  );
}

const TABS = [{ id: 'results', label: 'Kết quả' }, { id: 'transcript', label: 'Bản gỡ băng đầy đủ' }];

function DictationSummary({ drill }: { drill: Dictation }) {
  const { summary, results, completionTab } = drill;
  if (!summary) return null;
  const allFirst = summary.firstAttemptSegments === summary.totalSegments;
  return (
    <div className={shared.sections}>
      <Section title={`Đúng hoàn toàn ${summary.correctSegments} trên ${summary.totalSegments} câu`}>
        <p className={shared.text}>{`Trung bình mỗi câu bạn gõ đúng ${Math.round(summary.averageScore * 100)}% số từ.`}</p>
        <p className={shared.note}>
          {allFirst
            ? 'Toàn bộ kết quả trong lượt này là điểm chính thức lần đầu.'
            : `${summary.firstAttemptSegments} trên ${summary.totalSegments} câu là lần đầu; các câu làm thêm không thay điểm chính thức đã lưu.`}
        </p>
        <Tabs
          label="Tổng kết chép chính tả"
          items={TABS}
          active={completionTab}
          onChange={(id) => drill.setCompletionTab(id === 'transcript' ? 'transcript' : 'results')}
        >
          {completionTab === 'transcript' ? <DiffLegend /> : null}
          <ol className={shared.examples}>
            {results.map((result: any, index: number) => (
              <li key={result.attemptId}>
                <p className={shared.note}>{`Câu ${index + 1} · ${wordsRight(result)}`}</p>
                <p className={shared.conceptHead} lang="en">{result.reference}</p>
                {completionTab === 'transcript' ? <Diff diff={result.diff} /> : null}
              </li>
            ))}
          </ol>
        </Tabs>
        <p className={shared.actions}>
          <Button onClick={drill.restart}>Làm lại từ đầu</Button>
          <Button variant="secondary" href={BROWSE}>Chọn bài khác</Button>
        </p>
      </Section>
    </div>
  );
}

function DictationDrill(target: Target) {
  const drill = useStandaloneDictation(target);
  const top = useFocusOnChange(drill.phase === 'ready' || drill.phase === 'complete' ? drill.phase : null);
  return waitingState(drill, DICTATION_COPY.empty) ?? (
    <div ref={top} tabIndex={-1} className={shared.swap}>
      {drill.phase === 'complete' ? <DictationSummary drill={drill} /> : drill.segment ? <Sentence drill={drill} /> : null}
    </div>
  );
}

export function ListeningDrillV2({ page }: { page: ListeningDrillPage }) {
  const { status, accountKey, contentId } = useStandaloneTarget();
  const copy = page === 'dictation' ? DICTATION_COPY : MODE_COPY[MODES[page]];
  const key = `${accountKey || status}:${page}:${contentId || 'picker'}`;
  return (
    <PracticeListFrame
      title={copy.title}
      lede={copy.subtitle}
      parents={PARENTS}
      path={`/listening/${page}${contentId ? `?content_id=${encodeURIComponent(contentId)}` : ''}`}
    >
      {page === 'dictation'
        ? <DictationDrill key={key} accountKey={accountKey} contentId={contentId} />
        : <ExerciseDrill key={key} mode={MODES[page]} accountKey={accountKey} contentId={contentId} />}
    </PracticeListFrame>
  );
}
