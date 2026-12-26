'use client';

import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, Suspense, createContext, type ComponentProps, type ComponentType, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';

import { ClassLateNote } from '@/components/learner/class-late-note';
import { useAuth } from '@/lib/auth/auth-provider';
import { boundedExamSave, EXAM_READ_DEADLINE_MS, EXAM_SUBMIT_DEADLINE_MS } from '@/lib/exam-save-deadline.mjs';
import { createClockWatch } from '@/lib/clock-jump.mjs';
import { SLOW_RETRY_MS } from '@/lib/exam-slow-retry.mjs';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import { anonymousReadingScope, coreOperationRequest } from '@/lib/core-operation-intent.mjs';
import { startErrorMessage } from '@/lib/class-start-error.mjs';
import {
  answersFromRows,
  claimReadingAttemptRenderer,
  clockOffsetMs,
  createReadingSaveCoordinator,
  groupedReadingMcqChoiceCount,
  hasUsableClockSample,
  normalizeReadingBoot,
  READING_RENDERER_AFFINITY_PROTOCOL,
  AUTO_SUBMIT_RETRY_LIMIT,
  isFullTestRoom,
  readingDisplayQuestionRuns,
  readingExamParams,
  readingLibraryHref,
  readingPlayerQuery,
  readingQuestionInstruction,
  readingRemainingSeconds,
  reconcileReadingReload,
  readingReviewHref,
} from '@/lib/reading-exam-controller.mjs';
import { learnerPaperTitle } from '@/lib/learner-paper-title.mjs';
import { agreedToClose, answeredRows, otherOpenAttempt, refusedStart, startOverWarning, startPlan, type OtherOpenAttempt } from '@/lib/other-open-attempt.mjs';
import { corePlayerRouteRetired, corePlayerUrl } from '@/lib/core-player-affinity.mjs';
import { CorePlayerRetiredNotice, reportRetiredCorePlayerAttempt } from '@/components/core-player-retired-notice';
import { usePassageMarkdown } from '@/lib/use-passage-markdown';
import { PlainPassage } from '@/components/plain-passage';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { MockPostTestCapture } from '@/components/mock-post-test-capture';
import { useAttemptReviewFlags } from '@/lib/use-attempt-review-flags';
import { AttemptReviewFlagStatus, reviewFlagsFailed } from '@/components/attempt-review-flag-status';
import { formatReadingPassage } from '@/lib/reading-passage-presentation.mjs';
import {
  addSpan,
  buildScopeRanges,
  findSpanIndexAt,
  nodeOffsetToCharOffset,
  rangeToOffsets,
  readHighlightStore,
  readingHighlightScopeKey,
  removeSpanAt,
  scopeTextLength,
  writeHighlightStore,
  type HighlightSpan,
  type HighlightStore,
} from '@/lib/reading-highlight-model.mjs';
import { clearReadingMarks, type ReadingNote } from '@/lib/reading-notes-model.mjs';
import { numberedBlankPattern, plainDiagramPrompt } from '@/lib/numbered-blank.mjs';
import { examResultNextStepSummaryVi, examResultOutcomes } from '@/lib/exam-result-outcomes.mjs';
import { fetchNextReadingTest, type NextReadingTestLink } from '@/lib/next-library-item.mjs';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { useMockEmbedAnswers } from '@/lib/use-mock-embed-answers';
import { collectFlush } from '@/lib/exam-room/collect-flush.mjs';
import { useExamRoomFlag } from '@/lib/exam-room/use-exam-room-flag';
import { useUnsavedAnswersLeaveGuard } from '@/lib/use-unsaved-answers-leave-guard';
import { clockTime } from '@/lib/exam-room/submit-guard.mjs';
import { clearLocalCopy, localCopyExpiry, planLocalCopyReplay, readLocalCopy, removeAckedFromCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { ExamEntryGate } from '@/components/exam-room/exam-entry-gate';
import { ExamImage, ExamImageProvider } from '@/components/exam-room/exam-image';
import { FullTestNarrowNotice } from '@/components/exam-room/full-test-narrow-notice';
import type { ExamRoomQuestion, ExamRoomSaveStatus, ExamRoomSection, ExamRoomSession, ExamRoomSubmitOutcome } from '@/components/exam-room/types';
import { lazyLegacyRoom } from '@/components/exam-room/lazy-legacy-room';
import { useFullTestGate, useLiveMockSectionAuthorization } from '@/lib/use-full-test-gate';
import { CambridgeCohortNotice, isCambridgeCohortDeniedError } from '@/components/cambridge-cohort-notice';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';
import type * as ReadingRoomModule from './reading-exam-room';
import { ReadingPassageNotes, useReadingNotes, type ReadingPassageNotesHandle } from './reading-passage-notes';
import noteStyles from './reading-passage-notes.module.css';
import type { ReadingAskItem } from './reading-exam-room';
import { readingResultBandCell } from '@/lib/reading-result-band';
import { focusQuestionControl, questionFocusMode, questionFrame } from '@/lib/focus-question-control.mjs';

type AnswerMap = Map<number, string>;
type SaveState = Map<number, 'pending' | 'retrying' | 'failed'>;
// EXAMREAD-0067 H49.5: the room is loaded on first use (same pattern as the Writing/Quiz rooms), so a
// Reading page with the flag off never downloads the frame, tokens, base.css or fonts. LegacyRoomRoot
// (inside lazyLegacyRoom) brings av2-root, the font classes, tokens.css and base.css.
function lazyReadingRoomPiece<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const Piece = lazyLegacyRoom<P>(load);
  function ReadingRoomPiece(props: P) {
    return <Suspense fallback={<main className="exam-state-shell" role="status"><p className="exam-state-msg">Đang tải bài thi…</p></main>}><Piece {...props} /></Suspense>;
  }
  return ReadingRoomPiece;
}
const ReadingExamRoom = lazyReadingRoomPiece<ComponentProps<typeof ReadingRoomModule.ReadingExamRoom>>(
  () => import('./reading-exam-room').then((m) => m.ReadingExamRoom));
const ReadingRoomScreen = lazyReadingRoomPiece<ComponentProps<typeof ReadingRoomModule.ReadingRoomScreen>>(
  () => import('./reading-exam-room').then((m) => m.ReadingRoomScreen));
const ReadingRoomPassword = lazyReadingRoomPiece<ComponentProps<typeof ReadingRoomModule.ReadingRoomPassword>>(
  () => import('./reading-exam-room').then((m) => m.ReadingRoomPassword));
const ReadingRoomPrestart = lazyReadingRoomPiece<ComponentProps<typeof ReadingRoomModule.ReadingRoomPrestart>>(
  () => import('./reading-exam-room').then((m) => m.ReadingRoomPrestart));
const ReadingRoomState = lazyReadingRoomPiece<ComponentProps<typeof ReadingRoomModule.ReadingRoomState>>(
  () => import('./reading-exam-room').then((m) => m.ReadingRoomState));

type ExamPhase = 'loading' | 'error' | 'prestart' | 'inprogress' | 'submitting' | 'capture' | 'results' | 'sealed';

type Passage = {
  id?: string;
  passage_order?: number;
  title?: string;
  body_markdown?: string;
};

type Option = { label?: string; text?: string } | string;
type Question = {
  q_num: number;
  passage_order?: number;
  question_type?: string;
  prompt?: string;
  payload?: {
    options?: Option[];
    image_url?: string;
    instruction?: string;
    option_bank_title?: string;
    word_limit?: string;
    paragraph_labels?: string[];
    template?: {
      choose?: number;
      heading?: string;
      headers?: unknown[];
      paragraph_labels?: string[];
      rows?: unknown[][];
      summary_text?: string;
      image_alt?: string;
    };
  };
};

type ReadingTest = {
  test_id: string;
  title: string;
  module?: string;
  time_limit_minutes: number;
  total_questions: number;
  /** Server `reading_tests.test_type`; absent until the payload carries it (EXAMREAD-0067 FR-004). */
  test_type?: string | null;
  passages: Passage[];
  questions: Question[];
};

type Attempt = {
  attempt_id: string;
  started_at: string;
  time_limit_minutes: number;
  server_now?: string;
  renderer_affinity?: 'legacy' | 'next' | null;
  attempt_purpose?: string | null;
  source?: string;
  mock_sitting_id?: string | null;
  /** EXAMREAD-0067 FR-005: past the time limit plus grace; a missing field means not overdue. */
  submit_deadline_passed?: boolean;
};

/** `'changed'`: refused because more work is open than the learner agreed to close; the page asks again. */
type StartOutcome = boolean | 'unreachable' | 'changed';

const NO_NOTES: ReadingNote[] = [];

/**
 * The attempt is over for this tab: submitted here or elsewhere, confirmed,
 * flushed into a mock, overdue, or closed/replaced. Shared by the D-242
 * highlight cleanup and the D-330 leave guard so both read one condition.
 */
function readingAttemptFinished({ phase, submitOutcome, mockFlushed, closedAttemptId, attempt }: {
  phase: ExamPhase;
  submitOutcome: ExamRoomSubmitOutcome;
  mockFlushed: boolean;
  closedAttemptId: string | null;
  attempt: Attempt | null;
}) {
  const attemptId = attempt?.attempt_id ?? null;
  const attemptStatus = (attempt as { status?: string } | null)?.status;
  return phase === 'results'
    || phase === 'capture'
    || phase === 'sealed'
    || submitOutcome === 'confirmed'
    || submitOutcome === 'expired_unsubmitted'
    || mockFlushed
    || (attemptId !== null && closedAttemptId !== null && closedAttemptId === attemptId)
    || attemptStatus === 'submitted'
    || attempt?.submit_deadline_passed === true;
}

function formatTime(seconds: number) {
  const mins = Math.floor(seconds / 60);
  return `${String(mins).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function queryWithClassItem(path: string, classItem: string | null, sittingId: string | null = null) {
  const query = new URLSearchParams();
  if (classItem) query.set('class_item', classItem);
  if (sittingId) query.set('sitting_id', sittingId);
  const suffix = query.toString();
  return suffix ? `${path}${path.includes('?') ? '&' : '?'}${suffix}` : path;
}

function optionValue(option: Option) {
  if (typeof option === 'string') return option;
  return String(option.label ?? option.text ?? '');
}

function optionPrefix(option: Option) {
  if (typeof option === 'string') return '';
  return String(option.label ?? '');
}

function optionBodyText(option: Option) {
  if (typeof option === 'string') return option;
  return String(option.text ?? option.label ?? '');
}

function questionOptions(question: Question) {
  return Array.isArray(question.payload?.options) ? question.payload!.options! : [];
}

const formatPassageHtml = (html: string) => formatReadingPassage(html, document);

const PassageView = memo(function PassageView({
  passage,
  html,
}: {
  passage: Passage | null;
  html: string;
}) {
  const markup = useMemo(() => ({ __html: html }), [html]);
  if (!passage) return null;
  return (
    <>
      <p className="exam-passage__part">Reading Passage {passage.passage_order || 1}</p>
      <h1 className="exam-passage__title">{passage.title || 'Reading passage'}</h1>
      {html ? (
        <div className="reading-next-passage-body" dangerouslySetInnerHTML={markup} />
      ) : (
        <div className="reading-next-passage-body"><PlainPassage markdown={passage.body_markdown || ''} /></div>
      )}
    </>
  );
});

function InlineGap({ question, value, onChange }: {
  question: Question;
  value: string;
  onChange(value: string): void;
}) {
  const writable = useContext(ReadingWriteContext);
  const prompt = String(question.prompt || '');
  const match = /_{2,}/.exec(prompt);
  if (!match) return null;
  const before = prompt.slice(0, match.index);
  const after = prompt.slice(match.index + match[0].length);
  return (
    <p className="exam-q__prompt exam-q__prompt--inline">
      {before}
      <input
        aria-label={`Answer ${question.q_num}`}
        {...EXAM_TEXT_INPUT_PROPS}
        className="exam-q__gap exam-q__gap--inline reading-next-inline-gap"
        name={`q-${question.q_num}`}
        readOnly={!writable}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {after}
    </p>
  );
}

function rendersInlinePrompt(question: Question, options: Option[]) {
  const type = question.question_type || '';
  return /(?:sentence|summary|notes|table|form|short_answer|flow_chart|diagram_label)_completion|short_answer/.test(type)
    && /_{2,}/.test(String(question.prompt || ''))
    && !(type === 'summary_completion' && options.length);
}

// EXAMREAD-0067 FR-017 (0066): a tab that is not the writer shows its answer fields read-only (the frame also
// disables the panes; this puts the state on the fields themselves). The legacy page is always writable.
const ReadingWriteContext = createContext(true);

/** The question put to the server before an automatic submit, and any other clock read, waits this long at most. */
const CLOCK_READ_LIMIT_MS = 5000;
/** With this much time or less left on the server's clock, time is up. */
const TIME_UP_TOLERANCE_S = 2;
type AttemptReading = { state: 'in_progress' | 'not_in_progress' | 'unknown'; deadlinePassed?: boolean; sampled: boolean };

function readingSelectOptions(question: Question, options: Option[]): string[] | null {
  const type = question.question_type || '';
  if (['matching_headings', 'matching_sentence_endings'].includes(type)
      || (type === 'summary_completion' && options.length)) {
    return options.map(optionValue);
  }
  if (type === 'matching_information') {
    const flatLabels = question.payload?.paragraph_labels;
    const authored = Array.isArray(flatLabels) && flatLabels.length
      ? flatLabels : question.payload?.template?.paragraph_labels;
    return Array.isArray(authored) && authored.length
      ? authored.map(String)
      : options.length ? options.map(optionValue)
        : ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  }
  return null;
}

function isReadingGapQuestion(question: Question, sharedOptions?: Option[]): boolean {
  const type = question.question_type || '';
  const options = sharedOptions?.length ? sharedOptions : questionOptions(question);
  if (type === 'true_false_not_given' || type === 'yes_no_not_given' || type === 'mcq_single' || type === 'mcq_multi') {
    return false;
  }
  if (rendersInlinePrompt(question, options)) return true;
  return !readingSelectOptions(question, options);
}

function QuestionControl({ question, value, onChange, includePrompt = true }: {
  question: Question;
  value: string;
  includePrompt?: boolean;
  onChange(value: string): void;
}) {
  const writable = useContext(ReadingWriteContext);
  const type = question.question_type || '';
  const options = questionOptions(question);
  const inline = includePrompt && rendersInlinePrompt(question, options);
  if (inline) return <InlineGap question={question} value={value} onChange={onChange} />;

  if (type === 'true_false_not_given' || type === 'yes_no_not_given') {
    const choices = type === 'true_false_not_given'
      ? ['TRUE', 'FALSE', 'NOT GIVEN']
      : ['YES', 'NO', 'NOT GIVEN'];
    return <div className="exam-q__options exam-q__options--claims" role="radiogroup" aria-label={`Answer ${question.q_num}`}>
      {choices.map((choice) => <label className="exam-q__option exam-q__option--claim" key={choice}>
        <input type="radio" name={`q-${question.q_num}`} value={choice} checked={value === choice} disabled={!writable} onChange={() => onChange(choice)} />
        <span className="exam-q__option-text">{choice}</span>
      </label>)}
    </div>;
  }

  if (type === 'mcq_single') {
    return <div className="exam-q__options" role="radiogroup" aria-label={`Answer ${question.q_num}`}>{options.map((option) => {
      const answer = optionValue(option);
      const prefix = optionPrefix(option);
      return <label className="exam-q__option" key={answer}>
        <input type="radio" name={`q-${question.q_num}`} value={answer} checked={value === answer} disabled={!writable} onChange={() => onChange(answer)} />
        {prefix ? <span className="exam-q__option-prefix">{prefix}</span> : null}
        <span className="exam-q__option-text">{optionBodyText(option)}</span>
      </label>;
    })}</div>;
  }

  if (type === 'mcq_multi') {
    const selected = new Set(value.split(',').filter(Boolean));
    const choose = Number(question.payload?.template?.choose || 0);
    return <div className="exam-q__options exam-q__options--multi" role="group" aria-label={`Answer ${question.q_num}`}>
      {options.map((option) => {
        const answer = optionValue(option);
        const prefix = optionPrefix(option);
        const checked = selected.has(answer);
        const locked = !checked && choose > 0 && selected.size >= choose;
        return <label className="exam-q__option exam-q__option--checkbox" key={answer}>
          <input
            type="checkbox"
            value={answer}
            checked={checked}
            disabled={locked || !writable}
            onChange={(event) => {
              const next = new Set(selected);
              if (event.target.checked) next.add(answer); else next.delete(answer);
              onChange([...next].join(','));
            }}
          />
          {prefix ? <span className="exam-q__option-prefix">{prefix}</span> : null}
          <span className="exam-q__option-text">{optionBodyText(option)}</span>
        </label>;
      })}
    </div>;
  }

  const selectOptions = readingSelectOptions(question, options);
  if (selectOptions) {
    return (
      <select className="exam-q__select" aria-label={`Answer ${question.q_num}`} value={value} disabled={!writable} onChange={(event) => onChange(event.target.value)}>
        <option value="">— Select —</option>
        {selectOptions.map((option) => <option value={option} key={option}>{option}</option>)}
      </select>
    );
  }

  return (
    <input
      aria-label={`Answer ${question.q_num}`}
      {...EXAM_TEXT_INPUT_PROPS}
      className="exam-q__gap"
      name={`q-${question.q_num}`}
      placeholder="Type your answer…"
      readOnly={!writable}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

// While a save runs, a question's own status line is for screen readers only: shown, it pushed the next field away from
// the learner's tap. The bar at the bottom shows the save to everyone, in room of its own.
function QuestionCard({ question, answer, saveState, flagged, flagReady, current, onAnswer, onFlag, onCurrent }: {
  question: Question;
  answer: string;
  saveState?: 'pending' | 'retrying' | 'failed';
  flagged: boolean;
  flagReady: boolean;
  current: boolean;
  onAnswer(value: string): void;
  onFlag(): void;
  onCurrent(): void;
}) {
  const options = questionOptions(question);
  const hasInlinePrompt = rendersInlinePrompt(question, options);
  return (
    <article
      className={`exam-q${answer ? ' is-answered' : ''}${saveState ? ' is-unsaved' : ''}${current ? ' is-current' : ''}`}
      data-q={question.q_num}
      id={`q-${question.q_num}`}
      onFocus={onCurrent}
      onClick={onCurrent}
    >
      <span className="exam-q__num">{question.q_num}</span>
      <div className="exam-q__body">
        {question.payload?.image_url ? <ExamImage className="exam-diagram-image" src={question.payload.image_url} alt={`Question ${question.q_num} diagram`} imageKey={question.q_num} /> : null}
        {!hasInlinePrompt ? <p className="exam-q__prompt">{question.prompt || ''}</p> : null}
        <QuestionControl question={question} value={answer} onChange={onAnswer} />
        {isReadingGapQuestion(question) ? (
          <p className="lr-telex-hint" role="status">
            {hasVietnameseLetters(answer) ? TELEX_WARNING_TEXT : ''}
          </p>
        ) : null}
        {saveState ? <small className={saveState === 'failed' ? undefined : 'vh'} role="status" aria-live="polite">
          {saveState === 'pending' ? 'Saving…' : saveState === 'retrying' ? 'Retrying save…' : 'Not saved to the server.'}
        </small> : null}
      </div>
      <button className="exam-q__flag" type="button" aria-label={`Mark question ${question.q_num} for review`} aria-pressed={flagged} disabled={!flagReady} onClick={onFlag}>
        <span aria-hidden="true">{flagged ? 'Reviewing' : 'Review'}</span>
      </button>
    </article>
  );
}

const BANK_TITLES: Record<string, string> = {
  matching_headings: 'List of Headings',
  matching_features: 'List of Features',
  matching_sentence_endings: 'Sentence Endings',
  summary_completion: 'Word Bank',
};
const FLOWING_COMPLETION_TYPES = new Set([
  'sentence_completion', 'summary_completion', 'notes_completion', 'table_completion',
  'form_completion', 'flow_chart_completion', 'diagram_label_completion',
]);
const MONO_COMPLETION_TYPES = new Set(['table_completion', 'flow_chart_completion', 'diagram_label_completion']);
const STRUCTURED_COMPLETION_TYPES = new Set(['notes_completion', 'form_completion', 'sentence_completion']);

type QuestionRunProps = {
  run: Question[];
  part: number;
  answers: AnswerMap;
  saveStates: SaveState;
  flagged: Set<number>;
  flagReady: boolean;
  currentQuestion: number;
  onAnswer(qNum: number, value: string): void;
  onFlag(qNum: number): void;
  onCurrent(qNum: number): void;
};

function SaveHint({ state }: { state?: 'pending' | 'retrying' | 'failed' }) {
  if (!state) return null;
  return <small className={state === 'failed' ? 'reading-next-gap-save' : 'vh'} role="status" aria-live="polite">
    {state === 'pending' ? 'Saving…' : state === 'retrying' ? 'Retrying save…' : 'Not saved to the server.'}
  </small>;
}

function QuestionBank({ type, options, authoredTitle }: { type: string; options: Option[]; authoredTitle?: string }) {
  const title = typeof authoredTitle === 'string' && authoredTitle.trim()
    ? authoredTitle.trim() : BANK_TITLES[type];
  if (!title || !options.length) return null;
  const family = type === 'matching_headings' ? 'headings'
    : type === 'matching_features' ? 'features'
      : type === 'matching_sentence_endings' ? 'endings' : 'word-bank';
  return <aside className={`exam-${family}-box`} aria-label={title}>
    <p className={`exam-${family}-box__title`}>{title}</p>
    <ol className={`exam-${family}-box__list`}>{options.map((option) => {
      const prefix = optionPrefix(option);
      return <li className={`exam-${family}-box__item`} key={optionValue(option)}>
        {prefix ? <strong className={`exam-${family}-box__roman`}>{prefix}</strong> : null}
        <span className={`exam-${family}-box__text`}>{optionBodyText(option)}</span>
      </li>;
    })}</ol>
  </aside>;
}

function InlineRunAnswer({ question, sharedOptions, answer, saveState, flagged, flagReady, current, onAnswer, onFlag, onCurrent }: {
  question: Question;
  sharedOptions?: Option[];
  answer: string;
  saveState?: 'pending' | 'retrying' | 'failed';
  flagged: boolean;
  flagReady: boolean;
  current: boolean;
  onAnswer(value: string): void;
  onFlag(): void;
  onCurrent(): void;
}) {
  const controlQuestion = sharedOptions?.length
    ? { ...question, payload: { ...question.payload, options: sharedOptions } }
    : question;
  return <span
    className={`reading-next-flow-gap${answer ? ' is-answered' : ''}${saveState ? ' is-unsaved' : ''}${current ? ' is-current' : ''}`}
    data-q={question.q_num}
    id={`q-${question.q_num}`}
    onClick={onCurrent}
    onFocus={onCurrent}
  >
    <span className="exam-summary__gnum">{question.q_num}</span>{' '}
    <QuestionControl question={controlQuestion} value={answer} onChange={onAnswer} includePrompt={false} />
    <button className="reading-next-flow-flag" type="button" aria-label={`Flag question ${question.q_num} for review`} aria-pressed={flagged} disabled={!flagReady} onClick={onFlag}>⚑</button>
    <SaveHint state={saveState} />
  </span>;
}

function FlowingCompletionRun({ run, answers, saveStates, flagged, flagReady, currentQuestion, onAnswer, onFlag, onCurrent }: Omit<QuestionRunProps, 'part'>) {
  const first = run[0];
  const type = String(first.question_type || '');
  const summary = String(first.payload?.template?.summary_text || '');
  const sharedOptions = questionOptions(first);
  const byNumber = new Map(run.map((question) => [question.q_num, question]));
  const renderTemplate = (source: string, keyPrefix: string): ReactNode[] => {
    const nodes: ReactNode[] = [];
    let last = 0;
    let match: RegExpExecArray | null;
    // A trailing `____` after `{{n}}` is the same blank (RV-05), not a second gap.
    const marker = numberedBlankPattern();
    while ((match = marker.exec(source)) !== null) {
      if (match.index > last) nodes.push(source.slice(last, match.index));
      const qNum = Number(match[1]);
      const question = byNumber.get(qNum);
      nodes.push(question ? <InlineRunAnswer
        key={`${keyPrefix}-${qNum}`}
        question={question}
        sharedOptions={sharedOptions}
        answer={answers.get(qNum) || ''}
        saveState={saveStates.get(qNum)}
        flagged={flagged.has(qNum)} flagReady={flagReady}
        current={currentQuestion === qNum}
        onAnswer={(value) => onAnswer(qNum, value)}
        onFlag={() => onFlag(qNum)}
        onCurrent={() => onCurrent(qNum)}
      /> : match[0]);
      last = match.index + match[0].length;
    }
    if (last < source.length) nodes.push(source.slice(last));
    return nodes;
  };

  const showTelexSlot = run.some((question) => isReadingGapQuestion(question, sharedOptions));
  const telexHint = showTelexSlot ? (
    <p className="lr-telex-hint" role="status">
      {run.some((question) => hasVietnameseLetters(answers.get(question.q_num) || '')) ? TELEX_WARNING_TEXT : ''}
    </p>
  ) : null;

  const tableHeaders = Array.isArray(first.payload?.template?.headers)
    ? first.payload.template.headers : [];
  const tableRows = Array.isArray(first.payload?.template?.rows)
    ? first.payload.template.rows : [];
  let content: ReactNode;
  if (type === 'table_completion' && tableHeaders.length && tableRows.length) {
    content = <div className="exam-summary-table-wrap" data-question-type={type}>
      <table className="exam-summary-table">
        {first.payload?.template?.heading ? <caption>{String(first.payload.template.heading)}</caption> : null}
        <thead><tr>{tableHeaders.map((header: any, index: number) => <th scope="col" key={index}>{String(header ?? '')}</th>)}</tr></thead>
        <tbody>{tableRows.map((row: any[], rowIndex: number) => <tr key={rowIndex}>{row.map((cell: any, cellIndex: number) => {
          const lines = Array.isArray(cell) ? cell : [cell];
          const Cell = cellIndex === 0 ? 'th' : 'td';
          return <Cell scope={cellIndex === 0 ? 'row' : undefined} key={cellIndex}>
            {lines.map((line: any, lineIndex: number) => <div key={lineIndex}>{renderTemplate(String(line ?? ''), `table-${rowIndex}-${cellIndex}-${lineIndex}`)}</div>)}
          </Cell>;
        })}</tr>)}</tbody>
      </table>
    </div>;
  } else if (MONO_COMPLETION_TYPES.has(type)) {
    content = <div className="exam-gap-box exam-gap-box--summary" data-question-type={type}>
      <div className="exam-summary__mono">{renderTemplate(summary, 'mono')}</div>
    </div>;
  } else if (STRUCTURED_COMPLETION_TYPES.has(type)) {
    const lines = summary.split('\n').map((line) => line.trim()).filter(Boolean);
    content = <div className="exam-gap-box exam-gap-box--summary exam-gap-box--notes" data-question-type={type}>
      {lines.map((line, index) => {
        const bullet = /^[••\-*]\s+(.*)$/.exec(line);
        const className = bullet ? 'exam-note__bullet'
          : !line.includes('{{') ? (index === 0 ? 'exam-note__title' : 'exam-note__heading')
            : 'exam-note__line';
        return <div className={className} key={`${index}-${line}`}>{renderTemplate(bullet?.[1] || line, `line-${index}`)}</div>;
      })}
    </div>;
  } else {
    content = <div className="exam-gap-box exam-gap-box--summary" data-question-type={type}>
      <p className="exam-summary__prose">{renderTemplate(summary, 'prose')}</p>
    </div>;
  }
  return <>{content}{telexHint}</>;
}

function DiagramImageRun({ run, answers, saveStates, flagged, flagReady, currentQuestion, onAnswer, onFlag, onCurrent }: Omit<QuestionRunProps, 'part'>) {
  const writable = useContext(ReadingWriteContext);
  const first = run[0];
  const type = String(first.question_type || '');
  return <div className="exam-diagram-container" data-question-type={type}>
    <ExamImage
      className="exam-diagram-image"
      imageKey={first.q_num}
      src={first.payload?.image_url || ''}
      alt={typeof first.payload?.template?.image_alt === 'string' && first.payload.template.image_alt.trim()
        ? first.payload.template.image_alt.trim()
        : `${type === 'flow_chart_completion' ? 'Flow chart' : 'Labeled diagram'} for questions ${first.q_num}–${run.at(-1)?.q_num}`}
    />
    <ol className="exam-diagram-rows">{run.map((question) => <li
      className={`exam-diagram-row${saveStates.has(question.q_num) ? ' is-unsaved' : ''}${currentQuestion === question.q_num ? ' is-current' : ''}`}
      id={`q-${question.q_num}`}
      key={question.q_num}
      onClick={() => onCurrent(question.q_num)}
      onFocus={() => onCurrent(question.q_num)}
    >
      <span className="exam-diagram-row__num">{question.q_num}</span>
      <span className="exam-diagram-row__prompt">{plainDiagramPrompt(question.prompt)}</span>
      <input
        aria-label={`Answer ${question.q_num}`}
        {...EXAM_TEXT_INPUT_PROPS}
        className="exam-diagram-row__input"
        name={`q-${question.q_num}`}
        readOnly={!writable}
        value={answers.get(question.q_num) || ''}
        onChange={(event) => onAnswer(question.q_num, event.target.value)}
      />
      <button className="reading-next-flow-flag" type="button" aria-label={`Flag question ${question.q_num} for review`} aria-pressed={flagged.has(question.q_num)} disabled={!flagReady} onClick={() => onFlag(question.q_num)}>⚑</button>
      <SaveHint state={saveStates.get(question.q_num)} />
    </li>)}</ol>
    <p className="lr-telex-hint" role="status">
      {run.some((question) => hasVietnameseLetters(answers.get(question.q_num) || '')) ? TELEX_WARNING_TEXT : ''}
    </p>
  </div>;
}

function MatchingMatrixRun({ run, answers, saveStates, flagged, flagReady, currentQuestion, onAnswer, onFlag, onCurrent }: Omit<QuestionRunProps, 'part'>) {
  const writable = useContext(ReadingWriteContext);
  const options = questionOptions(run[0]);
  return <div className="reading-next-match-matrix-wrap" role="region" aria-label={`Answer choices for questions ${run[0].q_num} to ${run.at(-1)?.q_num}`} tabIndex={0}>
    <table className="reading-next-match-matrix">
      <thead><tr><th scope="col">Statement</th>{options.map((option) => <th scope="col" key={optionValue(option)}>{optionValue(option)}</th>)}<th scope="col">Review</th></tr></thead>
      <tbody>{run.map((question) => <tr
        className={`${answers.has(question.q_num) ? 'is-answered' : ''}${saveStates.has(question.q_num) ? ' is-unsaved' : ''}${currentQuestion === question.q_num ? ' is-current' : ''}`}
        id={`q-${question.q_num}`}
        key={question.q_num}
        onClick={() => onCurrent(question.q_num)}
        onFocus={() => onCurrent(question.q_num)}
      >
        <th scope="row"><div className="reading-next-matrix-statement"><span className="exam-q__num">{question.q_num}</span><span>{question.prompt || ''}</span></div></th>
        {options.map((option) => {
          const value = optionValue(option);
          return <td key={value}><label aria-label={`Question ${question.q_num}: ${value}`} onFocus={(event) => event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })}>
            <input type="radio" name={`q-${question.q_num}`} value={value} checked={answers.get(question.q_num) === value} disabled={!writable} onChange={() => onAnswer(question.q_num, value)} />
            <span className="reading-next-matrix-letter" aria-hidden="true">{value}</span>
          </label></td>;
        })}
        <td><button className="reading-next-matrix-review" type="button" aria-label={`Mark question ${question.q_num} for review`} aria-pressed={flagged.has(question.q_num)} disabled={!flagReady} onClick={() => onFlag(question.q_num)}>Review</button></td>
      </tr>)}</tbody>
    </table>
  </div>;
}

function GroupedMcqRun({ run, answers, saveStates, flagged, flagReady, onAnswer, onFlag }: Omit<QuestionRunProps, 'part' | 'currentQuestion' | 'onCurrent'>) {
  const writable = useContext(ReadingWriteContext);
  const first = run[0];
  const options = questionOptions(first);
  const choose = groupedReadingMcqChoiceCount(run);
  const selected = new Set(run.map((question) => answers.get(question.q_num) || '').filter(Boolean));
  const update = (value: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(value); else next.delete(value);
    const ordered = options.map(optionValue).filter((option) => next.has(option)).slice(0, choose);
    run.forEach((question, index) => onAnswer(question.q_num, ordered[index] || ''));
  };
  return <article className={`exam-q exam-q--grouped-mcq${selected.size ? ' is-answered' : ''}`} id={`q-${first.q_num}`} data-q-group={run.map((question) => question.q_num).join(' ')}>
    <div className="exam-grouped-mcq__numbers" aria-label={`Questions ${first.q_num} to ${run.at(-1)?.q_num}`}>
      {run.map((question, index) => <span className="exam-q__num" id={index ? `q-${question.q_num}` : undefined} key={question.q_num}>{question.q_num}</span>)}
    </div>
    <div className="exam-q__body">
      <p className="exam-q__prompt">{first.prompt || ''}</p>
      <div className="exam-q__options exam-q__options--multi" role="group" aria-label={`Choose ${choose} answers for questions ${first.q_num} to ${run.at(-1)?.q_num}`}>
        {options.map((option) => {
          const value = optionValue(option);
          const checked = selected.has(value);
          return <label className="exam-q__option exam-q__option--checkbox" key={value}>
            <input type="checkbox" value={value} checked={checked} disabled={!writable || (!checked && selected.size >= choose)} onChange={(event) => update(value, event.target.checked)} />
            {optionPrefix(option) ? <span className="exam-q__option-prefix">{optionPrefix(option)}</span> : null}
            <span className="exam-q__option-text">{optionBodyText(option)}</span>
          </label>;
        })}
      </div>
      <div className="exam-grouped-mcq__status">{run.map((question) => <span key={question.q_num}>
        <SaveHint state={saveStates.get(question.q_num)} />
      </span>)}</div>
    </div>
    <div className="exam-grouped-mcq__flags">{run.map((question) => <button
      className="exam-q__flag"
      type="button"
      key={question.q_num}
      aria-label={`Flag question ${question.q_num} for review`}
      aria-pressed={flagged.has(question.q_num)} disabled={!flagReady}
      onClick={() => onFlag(question.q_num)}
    >⚑ {question.q_num}</button>)}</div>
  </article>;
}

function QuestionRun({ run, part, answers, saveStates, flagged, flagReady, currentQuestion, onAnswer, onFlag, onCurrent }: QuestionRunProps) {
  const first = run[0];
  const type = String(first.question_type || '');
  const options = questionOptions(first);
  const hasBank = !!BANK_TITLES[type] && (type !== 'summary_completion' || options.length > 0);
  const hasImageVariant = ['diagram_label_completion', 'flow_chart_completion'].includes(type)
    && !!first.payload?.image_url;
  const hasFlowingTemplate = FLOWING_COMPLETION_TYPES.has(type)
    && typeof first.payload?.template?.summary_text === 'string';
  const groupedMcq = groupedReadingMcqChoiceCount(run) > 0;
  return <section className="exam-questions__group" data-question-type={type}>
    <div className="exam-questions__instructions exam-questions__instructions--type" data-question-type={type}>
      {readingQuestionInstruction(run, part)}
    </div>
    {hasBank ? <QuestionBank type={type} options={options} authoredTitle={first.payload?.option_bank_title} /> : null}
    {groupedMcq ? <GroupedMcqRun run={run} answers={answers} saveStates={saveStates} flagged={flagged} flagReady={flagReady} onAnswer={onAnswer} onFlag={onFlag} />
      : type === 'matching_features' && options.length ? <MatchingMatrixRun run={run} answers={answers} saveStates={saveStates} flagged={flagged} flagReady={flagReady} currentQuestion={currentQuestion} onAnswer={onAnswer} onFlag={onFlag} onCurrent={onCurrent} />
      : hasImageVariant ? <DiagramImageRun run={run} answers={answers} saveStates={saveStates} flagged={flagged} flagReady={flagReady} currentQuestion={currentQuestion} onAnswer={onAnswer} onFlag={onFlag} onCurrent={onCurrent} />
      : hasFlowingTemplate ? <FlowingCompletionRun run={run} answers={answers} saveStates={saveStates} flagged={flagged} flagReady={flagReady} currentQuestion={currentQuestion} onAnswer={onAnswer} onFlag={onFlag} onCurrent={onCurrent} />
        : run.map((question) => <QuestionCard
          key={question.q_num}
          question={question}
          answer={answers.get(question.q_num) || ''}
          saveState={saveStates.get(question.q_num)}
          flagged={flagged.has(question.q_num)} flagReady={flagReady}
          current={currentQuestion === question.q_num}
          onAnswer={(value) => onAnswer(question.q_num, value)}
          onFlag={() => onFlag(question.q_num)}
          onCurrent={() => onCurrent(question.q_num)}
        />)}
  </section>;
}

export function ResultView({ result, title, attemptId, anonId, from: rawFrom, sittingId, testId, testType, module, adminPreview, share, classItem, onRetry }: {
  result: any;
  title: string;
  attemptId: string | null;
  anonId: string | null;
  from: string | null;
  sittingId: string | null;
  testId?: string | null;
  testType?: string | null;
  module?: string | null;
  adminPreview?: boolean;
  share?: string | null;
  classItem?: string | null;
  onRetry?: () => void;
}) {
  const from = rawFrom || (classItem ? 'my-class' : null);
  const [nextTest, setNextTest] = useState<NextReadingTestLink | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const fetchPage = async (path: string, signal?: AbortSignal) => {
      if (window.api?.getWith) return window.api.getWith(path, undefined, { signal, noRedirect: true });
      if (window.api?.get) return window.api.get(path);
      return null;
    };
    void fetchNextReadingTest({
      fetchPage,
      currentTestId: testId,
      testType,
      from,
      adminPreview,
      share,
      sittingId,
      classItem,
      signal: controller.signal,
    }).then((resolved) => {
      if (!controller.signal.aborted) setNextTest(resolved);
    });
    return () => controller.abort();
  }, [adminPreview, classItem, from, share, sittingId, testId, testType]);

  const rows = Array.isArray(result?.per_question) ? result.per_question : [];
  const maxScore = Number(result?.max_score ?? rows.length) || rows.length;
  const score = Number.isFinite(Number(result?.score)) ? Number(result.score) : rows.filter((row: any) => row.correct).length;
  const outcomes = examResultOutcomes(rows);
  const accuracy = maxScore ? Math.round((score / maxScore) * 100) : 0;
  const bandCell = readingResultBandCell({
    band: result?.band_estimate, score, maxScore, isGeneralTraining: (result?.module || module) === 'general_training',
  });
  return (
    <main className="exam-result-shell reading-next-state">
      <section className="exam-result-page" aria-labelledby="reading-result-title">
        <header className="exam-result-heading">
          <div>
            <p className="exam-result-eyebrow">READING · HOÀN THÀNH</p>
            <h1 id="reading-result-title">Kết quả</h1>
            <p>{title}</p>
          </div>
          <span className="exam-result-status">Đã nộp</span>
        </header>
        <ClassLateNote kind="reading" attemptId={attemptId} classWork={!adminPreview && (Boolean(classItem) || from === 'my-class')} />

        <section className="exam-result-hero" aria-label="Tổng quan kết quả">
          <div className="exam-result-band">
            <span>{bandCell.label}</span>
            <strong>{bandCell.value}</strong>
            <small>{bandCell.note}</small>
          </div>
          <div className="exam-result-metrics">
            <div><span>Đúng</span><strong>{score}<small>/{maxScore}</small></strong></div>
            <div><span>Chính xác</span><strong>{accuracy}<small>%</small></strong></div>
            <div><span>Sai</span><strong>{outcomes.incorrect}</strong></div>
            <div><span>Chưa làm</span><strong>{outcomes.unanswered}</strong></div>
          </div>
        </section>

        <section className="exam-result-review-card" aria-labelledby="reading-result-review-title">
          <div className="exam-result-section-heading">
            <div><p>BẢN ĐỒ CÂU HỎI</p><h2 id="reading-result-review-title">Tổng quan {maxScore} câu</h2></div>
            <div className="exam-result-legend" aria-label="Chú giải"><span className="is-correct" />Đúng <span className="is-wrong" />Sai <span className="is-empty" />Chưa làm</div>
          </div>
          <div className="exam-result-question-map">{rows.map((row: any) => {
            const empty = !String(row.user_answer ?? '').trim();
            return <span className={empty ? 'is-empty' : row.correct ? 'is-correct' : 'is-wrong'} aria-label={`Câu ${row.q_num}: ${empty ? 'chưa làm' : row.correct ? 'đúng' : 'sai'}`} key={row.q_num}>{row.q_num}</span>;
          })}</div>
        </section>

        <section className="exam-result-next-step" aria-labelledby="reading-next-title">
          <div><p className="exam-result-eyebrow">BƯỚC TIẾP THEO</p><h2 id="reading-next-title">Làm gì tiếp</h2><p>{examResultNextStepSummaryVi(outcomes, 'So sánh bài đọc, đáp án và giải thích chi tiết từng câu.')}</p></div>
          <div className="exam-result-actions">
            {attemptId ? <a className="exam-btn exam-btn--primary" href={readingReviewHref(attemptId, { anonId, from, sittingId, classItem })}>Xem lại đáp án <span aria-hidden="true">→</span></a> : null}
            {onRetry ? <button className="exam-btn" type="button" onClick={onRetry}>Làm lại đề này</button> : null}
            {nextTest ? <a className="exam-btn exam-btn--primary" href={nextTest.href}>Đề tiếp: {nextTest.title} <span aria-hidden="true">→</span></a> : null}
            <a className="exam-btn" href={readingLibraryHref(from, sittingId)}>Về danh sách đề</a>
            {onRetry && classItem ? <p className="exam-result-retry-note">Làm lại chỉ để luyện thêm, không đổi điểm ở lớp.</p> : null}
          </div>
        </section>
      </section>
    </main>
  );
}

/**
 * D-203 / READING-STALE-TAB-SUBMIT-1: non-room `submit()` sends only answers
 * still pending/failed in `coordinator` or differing from `serverAnswers`
 * (including blanked-out answers deleted from `answers`), so a stale tab
 * never overwrites newer edits saved by another tab.
 */
export function readingSubmitAnswers({
  coordinator,
  answers,
  serverAnswers,
}: {
  coordinator: { snapshot?: () => Map<number, unknown> } | null | undefined;
  answers: AnswerMap;
  serverAnswers: AnswerMap;
}): { q_num: number; user_answer: string }[] {
  if (!coordinator) {
    return [...answers].map(([q_num, user_answer]) => ({ q_num, user_answer }));
  }
  const pending = coordinator.snapshot?.();
  const keys = new Set<number>([
    ...(pending ? pending.keys() : []),
    ...answers.keys(),
    ...serverAnswers.keys(),
  ]);
  const out: { q_num: number; user_answer: string }[] = [];
  for (const qNum of [...keys].sort((a, b) => a - b)) {
    const localVal = answers.get(qNum) ?? '';
    const serverVal = serverAnswers.get(qNum) ?? '';
    if (pending?.has(qNum) || localVal !== serverVal) {
      out.push({ q_num: qNum, user_answer: localVal });
    }
  }
  return out;
}

const READING_REIMPORT_IN_PROGRESS_CODE = 'reading_reimport_in_progress';
const READING_REIMPORT_503_FALLBACK =
  'Đề đang được cập nhật nên chưa thể chấm bài lúc này. Các đáp án đã đồng bộ trước đó vẫn được giữ nguyên; nếu bạn vừa sửa đáp án chưa kịp lưu, hãy giữ nguyên trang và nộp lại sau ít phút.';

export function ReadingExamSession() {
  const { status, user } = useAuth();
  const [params, setParams] = useState<ReturnType<typeof readingExamParams> | null>(null);
  const [phase, setPhase] = useState<ExamPhase>('loading');
  // D-442: attempt pinned to the removed legacy page; show the notice, never navigate there.
  const [retiredAttempt, setRetiredAttempt] = useState(false);
  const [error, setError] = useState('');
  // A start refused for a reason other than the connection: its only ways on, in order.
  const [errorLinks, setErrorLinks] = useState<Array<{ href: string; label: string }> | null>(null);
  const [otherAttempt, setOtherAttempt] = useState<OtherOpenAttempt | null>(null);
  /** Not 0: the server has just refused a start that would close more than the learner agreed to; ask again. */
  const [askAgain, setAskAgain] = useState(0);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);
  const [test, setTest] = useState<ReadingTest | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [resumeAvailable, setResumeAvailable] = useState(false);
  const [admissionRequired, setAdmissionRequired] = useState(false);
  const [answers, setAnswers] = useState<AnswerMap>(() => new Map());
  const answersRef = useRef<AnswerMap>(answers);
  const [saveStates, setSaveStates] = useState<SaveState>(() => new Map());
  const [currentPart, setCurrentPart] = useState(1);
  const [currentQuestion, setCurrentQuestion] = useState(1);
  const [splitPercent, setSplitPercent] = useState(50);
  const [selectionMenu, setSelectionMenu] = useState<{
    x: number;
    y: number;
    canHighlight: boolean;
    canNote: boolean;
    clearTarget: { scopeKey: string; offset: number } | null;
  } | null>(null);
  const [highlightVersion, setHighlightVersion] = useState(0);
  const [scopeMountVersion, setScopeMountVersion] = useState(0);
  const [mockFlushed, setMockFlushed] = useState(false);
  const [replacedAttemptId, setReplacedAttemptId] = useState<string | null>(null);
  const [closedAttemptId, setClosedAttemptId] = useState<string | null>(null);
  // Set only when this tab read the attempt again and found it over: a submit sent by this tab also closes the attempt.
  const [closedElsewhere, setClosedElsewhere] = useState<{ attemptId: string; how: 'reviewable' | 'submitted' | 'unknown' } | null>(null);
  const [previewFlags, setPreviewFlags] = useState<Set<number>>(() => new Set());
  const [remaining, setRemaining] = useState(0);
  const clockOffsetMsRef = useRef(0);
  const hasClockSampleRef = useRef(false);
  const slowBootUnsampledRef = useRef(false);
  const [clockWatch] = useState(() => createClockWatch());
  const [clockRefreshState, setClockRefreshState] = useState<'idle' | 'refreshing' | 'failed'>('idle');
  const clockRefreshStateRef = useRef<'idle' | 'refreshing' | 'failed'>('idle');
  const updateClockRefreshState = useCallback((next: 'idle' | 'refreshing' | 'failed') => {
    clockRefreshStateRef.current = next;
    setClockRefreshState(next);
  }, []);
  const writeRightSeqRef = useRef(0);
  const recordClockSample = useCallback((serverNow: string | undefined, sentAt: number, receivedAt: number, fromBoot = false) => {
    clockOffsetMsRef.current = clockOffsetMs(serverNow, sentAt, receivedAt, clockOffsetMsRef.current);
    const usable = hasUsableClockSample(serverNow, sentAt, receivedAt);
    clockWatch.mark({ good: usable });
    if (usable) {
      hasClockSampleRef.current = true;
      slowBootUnsampledRef.current = false;
    } else if (fromBoot && serverNow && Number.isFinite(sentAt) && Number.isFinite(receivedAt)
        && receivedAt - sentAt > 5000 && !hasClockSampleRef.current) {
      slowBootUnsampledRef.current = true;
    }
  }, [clockWatch]);
  // The server is being asked how much time is left before an automatic submit: the paper is locked meanwhile.
  // The ref names the question in progress; an answer that comes back after it changed is dropped.
  const timeCheckRef = useRef<object | null>(null);
  const [timeChecking, setTimeChecking] = useState(false);
  const endTimeCheck = useCallback(() => { timeCheckRef.current = null; setTimeChecking(false); }, []);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [displaySize, setDisplaySize] = useState('medium');
  const [displayTheme, setDisplayTheme] = useState('default');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // EXAMREAD-0067: everything below is used only while `examRoomEnabled('reading')` is on.
  const [roomOn, setRoomOn] = useState(false);
  const [sessionState, setSessionState] = useState<ExamRoomSession>('active');
  const [submitOutcome, setSubmitOutcome] = useState<ExamRoomSubmitOutcome>('idle');
  const [passwordNeeded, setPasswordNeeded] = useState(false);
  const [passwordWrong, setPasswordWrong] = useState(false);
  const [cambridgeBlocked, setCambridgeBlocked] = useState(false);
  const [expiredError, setExpiredError] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [ask, setAsk] = useState<ReadingAskItem[]>([]);
  const passwordTriedRef = useRef(false);
  // The frame's one-writing-tab lock starts as "not yet": nothing is typed, replayed or submitted until it says so.
  // Admin preview and the mock embed have no lock (FR-016, FR-017).
  const canWriteRef = useRef(false);
  const [canWrite, setCanWrite] = useState(false);
  const guardedRef = useRef(false);
  const secureCopyRef = useRef<(() => boolean) | null>(null);
  const submittingRef = useRef(false);
  const replayedRef = useRef<string | null>(null);
  const serverAnswersRef = useRef<AnswerMap>(new Map());
  const serverAnswersGenerationRef = useRef(0);
  const activeAttemptIdRef = useRef<string | null>(null);
  const questionSaveSeqRef = useRef<Map<number, number>>(new Map());
  const coordinatorRef = useRef<any>(null);
  const collectionFrozenRef = useRef(false);
  const roomFlushRef = useRef<{ done: Promise<boolean>; cancel: () => void } | null>(null);
  // Only the new mock room asks for a second send; the old one flushes as before.
  const flushForRoom = useCallback((resend: boolean): Promise<boolean> | undefined => {
    roomFlushRef.current?.cancel();
    roomFlushRef.current = null;
    if (!resend || !coordinatorRef.current) return coordinatorRef.current?.flush?.();
    roomFlushRef.current = collectFlush(coordinatorRef.current);
    return roomFlushRef.current.done;
  }, []);
  useEffect(() => () => roomFlushRef.current?.cancel(), []);
  const ownerRef = useRef<string | null>(null);
  const bootKeyRef = useRef<string | null>(null);
  const autoSubmittedRef = useRef(false);
  const autoEnteredMockRef = useRef(false);
  const pendingHighlightRef = useRef<{ scopeKey: string; span: HighlightSpan; scopeKind: 'p' | 'q' } | null>(null);
  const highlightStoreRef = useRef<HighlightStore>({});
  const highlightLoadedAttemptRef = useRef<string | null>(null);
  const trackedHighlightAttemptRef = useRef<string | null>(null);
  const closedAttemptIdRef = useRef<string | null>(null);
  const highlightRangesRef = useRef<Range[]>([]);
  const passageScopeRef = useRef<HTMLElement | null>(null);
  const passageNotesRef = useRef<ReadingPassageNotesHandle | null>(null);
  const selectionToolsRef = useRef<HTMLDivElement | null>(null);
  const questionScopeRef = useRef<HTMLElement | null>(null);
  const setPassageScopeEl = useCallback((el: HTMLElement | null) => {
    const prev = passageScopeRef.current;
    passageScopeRef.current = el;
    if (el && el !== prev) setScopeMountVersion((v) => v + 1);
  }, []);
  const setQuestionScopeEl = useCallback((el: HTMLElement | null) => {
    const prev = questionScopeRef.current;
    questionScopeRef.current = el;
    if (el && el !== prev) setScopeMountVersion((v) => v + 1);
  }, []);
  const submitDialogRef = useRef<HTMLDivElement>(null);
  const submitCancelRef = useRef<HTMLButtonElement>(null);
  const helpDialogRef = useRef<HTMLDivElement>(null);
  const jumpFrameRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (jumpFrameRef.current != null) {
      cancelAnimationFrame(jumpFrameRef.current);
      jumpFrameRef.current = null;
    }
  }, []);
  const helpCloseRef = useRef<HTMLButtonElement>(null);

  useDialogFocus({ open: submitOpen, busy: phase === 'submitting', onClose: () => setSubmitOpen(false), dialogRef: submitDialogRef, initialFocusRef: submitCancelRef });
  useDialogFocus({ open: helpOpen, onClose: () => setHelpOpen(false), dialogRef: helpDialogRef, initialFocusRef: helpCloseRef });

  useEffect(() => { answersRef.current = answers; }, [answers]);
  const displayPersistReady = useRef(false);
  // FR-004: the server's `test_type` decides; `from=full` in the URL only picks the way back.
  const roomFullTest = roomOn && isFullTestRoom({ testType: test?.test_type, mockEmbed: !!params?.mockEmbed, adminPreview: !!params?.adminPreview });
  const isFullReadingEntry = Boolean(
    !params?.classItem
    && !params?.adminPreview
    && (test?.test_type === 'full' || admissionRequired),
  );
  const canResumeOnPhone = Boolean(resumeAvailable && attempt?.submit_deadline_passed !== true);
  const readingAttemptActive = Boolean(attempt?.attempt_id && ['inprogress', 'submitting'].includes(phase));
  const phoneGate = useFullTestGate({
    attemptActive: readingAttemptActive,
    preferOuterViewport: Boolean(params?.mockEmbed),
  });
  const shouldCheckLiveMock = Boolean(
    params?.sittingId
    && isFullReadingEntry
    && !canResumeOnPhone
    && phoneGate.decision === 'blocked',
  );
  const liveMockAuth = useLiveMockSectionAuthorization({
    enabled: shouldCheckLiveMock,
    sittingId: params?.sittingId,
    section: 'reading',
    paperId: test?.test_id || params?.testId,
  });
  const mockSectionPermitted = liveMockAuth === 'authorized';
  const mockSectionChecking = shouldCheckLiveMock && (liveMockAuth === 'idle' || liveMockAuth === 'checking');
  const allowNarrowSectionEntry = phoneGate.decision === 'allowed' || mockSectionPermitted;
  const guarded = roomOn && !params?.adminPreview && !params?.mockEmbed;
  guardedRef.current = guarded;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const isAttemptClosed = Boolean(attempt?.attempt_id && closedAttemptId === attempt.attempt_id);
  const writeAllowed = (!guarded || canWrite) && !isAttemptClosed;
  const uncalibratedSlowBoot = (guarded && slowBootUnsampledRef.current) || clockRefreshState !== 'idle';

  // The link and the saved choices are read at once; the page starts (`params`) only when the room is known.
  const roomFlag = useExamRoomFlag('reading');
  const linkRef = useRef<ReturnType<typeof readingExamParams> | null>(null);
  useEffect(() => {
    try {
      linkRef.current = readingExamParams(window.location.search);
      setDisplaySize(localStorage.getItem('ielts-text-size') || 'medium');
      setDisplayTheme(localStorage.getItem('ielts-exam-theme') || 'default');
    } catch {
      // G02-T11: no valid test in the link → back to Reading with a notice.
      leaveForParent('/reading/test');
    }
  }, []);
  useEffect(() => {
    if (roomFlag === null || !linkRef.current) return;
    setRoomOn(roomFlag);
    setParams(linkRef.current);
  }, [roomFlag]);

  useEffect(() => {
    document.body.dataset.textSize = displaySize;
    // FR-004: the room keeps the Options choices (key `ielts-exam-theme`); a full test room stays light.
    document.body.dataset.examTheme = roomFullTest ? 'default' : displayTheme;
    // The first run still holds the defaults (storage is read in an effect above): it must not overwrite the saved choice.
    if (!displayPersistReady.current) { displayPersistReady.current = true; return; }
    try {
      localStorage.setItem('ielts-text-size', displaySize);
      if (!roomFullTest) localStorage.setItem('ielts-exam-theme', displayTheme);
    } catch {}
  }, [displaySize, displayTheme, roomFullTest]);

  const anonCapability = useCallback(() => {
    if (!params?.share) return undefined;
    try {
      return localStorage.getItem(`reading-anon:${params.share}`) || undefined;
    } catch { return undefined; }
  }, [params?.share]);

  const anonHeaders = useCallback(() => {
    const value = anonCapability();
    return value ? { 'X-Reading-Anon': value } : undefined;
  }, [anonCapability]);

  const flagApi = useAttemptReviewFlags({
    attemptId: attempt?.attempt_id, domain: 'reading',
    ownerScope: params?.share ? `share:${params.share}:${anonCapability() || ''}` : user?.id || '',
    enabled: !!attempt && (params?.share ? true : status === 'signed-in') && !['results', 'sealed', 'capture'].includes(phase),
    headers: params?.share ? anonHeaders : undefined,
    lang: roomOn ? 'en' : 'vi',
  });
  const flagged = params?.adminPreview ? previewFlags : flagApi.flagged;
  const flagReady = !!params?.adminPreview || (phase === 'inprogress' && flagApi.ready);

  const passwordHeaders = useCallback(() => {
    if (!params?.testId) return undefined;
    try {
      const value = sessionStorage.getItem(`reading-pw:${params.testId}`);
      return value ? { 'X-Reading-Password': value } : undefined;
    } catch { return undefined; }
  }, [params?.testId]);

  const claimAttempt = useCallback(async (attemptId: string) => {
    if (!params) throw new Error('Missing test ID.');
    const canonical = await claimReadingAttemptRenderer({
      api: window.api,
      attemptId,
      renderer: 'next',
      headers: params.share ? anonHeaders() : undefined,
    });
    if (canonical !== 'next') {
      if (corePlayerRouteRetired('reading_exam', canonical)) {
        reportRetiredCorePlayerAttempt('reading_exam', attemptId);
        setRetiredAttempt(true);
        return false;
      }
      window.location.replace(corePlayerUrl('reading_exam', canonical, readingPlayerQuery(params)));
      return false;
    }
    return true;
  }, [anonHeaders, params]);

  const boot = useCallback(async () => {
    if (!params) return;
    const ready = await whenGlobalReady(() => !!window.api?.getWith, 'window.api (Reading exam)');
    if (!ready) throw new Error('Unable to connect. Please try again.');
    if (params.adminPreview) {
      const adminTest = await window.api.get<any>(
        `/admin/reading/content/tests/${encodeURIComponent(params.testId!)}`,
      );
      const normalized = normalizeReadingBoot({ test: adminTest, in_progress: null }, params.testId) as { test: ReadingTest; inProgress: null };
      setTest(normalized.test);
      setCurrentPart(Number(normalized.test.passages[0]?.passage_order || 1));
      setCurrentQuestion(Number(normalized.test.questions[0]?.q_num || 1));
      answersRef.current = new Map(); setAnswers(new Map()); setAttempt(null); setResumeAvailable(false);
      activeAttemptIdRef.current = null;
      serverAnswersGenerationRef.current += 1;
      questionSaveSeqRef.current.clear();
      serverAnswersRef.current = new Map();
      setPhase('inprogress');
      return;
    }
    const path = params.share
      ? `/api/reading/test/share/${encodeURIComponent(params.share)}/boot`
      : queryWithClassItem(`/api/reading/test/${encodeURIComponent(params.testId!)}/boot`, params.classItem, params.sittingId);
    const sentAt = Date.now();
    const payload = await window.api.getWith<any>(
      path,
      params.share ? anonHeaders() : passwordHeaders(),
      params.share ? { noRedirect: true } : undefined,
    );
    const receivedAt = Date.now();
    const normalized = normalizeReadingBoot(payload, params.testId) as { test: ReadingTest; inProgress: Attempt & { answers: any[] } | null };
    const other = params.share ? null : otherOpenAttempt(payload);
    if (normalized.inProgress && !await claimAttempt(normalized.inProgress.attempt_id)) return;
    recordClockSample(normalized.inProgress?.server_now, sentAt, receivedAt, !params.mockEmbed && !params.adminPreview);
    setTest({ ...normalized.test, title: learnerPaperTitle(normalized.test.title, 'Reading Test') });
    setCurrentPart(Number(normalized.test.passages[0]?.passage_order || 1));
    setCurrentQuestion(Number(normalized.test.questions[0]?.q_num || 1));
    if (normalized.inProgress) {
      const restored = answersFromRows(normalized.inProgress.answers);
      answersRef.current = restored;
      setAnswers(new Map(restored));
      setAttempt(normalized.inProgress);
      setResumeAvailable(true);
    } else {
      answersRef.current = new Map();
      setAnswers(new Map());
      setAttempt(null);
      setResumeAvailable(false);
    }
    setOtherAttempt(other);
    setAdmissionRequired(false);
    setPasswordNeeded(false);
    const nextAttemptId = normalized.inProgress ? normalized.inProgress.attempt_id : null;
    if (activeAttemptIdRef.current && activeAttemptIdRef.current !== nextAttemptId) {
      setReplacedAttemptId(activeAttemptIdRef.current);
    }
    if (nextAttemptId && nextAttemptId !== closedAttemptIdRef.current) {
      closedAttemptIdRef.current = null;
      setClosedAttemptId(null);
    }
    activeAttemptIdRef.current = nextAttemptId;
    writeRightSeqRef.current += 1;
    updateClockRefreshState('idle');
    serverAnswersGenerationRef.current += 1;
    questionSaveSeqRef.current.clear();
    serverAnswersRef.current = normalized.inProgress ? answersFromRows(normalized.inProgress.answers) : new Map();
    setPhase('prestart');
    return { ...normalized, other };
  }, [anonHeaders, claimAttempt, params, passwordHeaders, recordClockSample]);

  const bootWithRecovery = useCallback(async () => {
    if (!params) return null;
    setRetiredAttempt(false);
    setError(''); setErrorLinks(null); setOtherAttempt(null); setAskAgain(0);
    setSubmitNotice(null);
    setPasswordNeeded(false);
    setCambridgeBlocked(false);
    setPhase('loading');
    let caught: any = null;
    try {
      return await boot();
    } catch (error) {
      caught = error;
    }
    if (!params.share && caught?.status === 409 && caught?.detail?.reason === 'admission_required') {
      activeAttemptIdRef.current = null;
      serverAnswersGenerationRef.current += 1;
      questionSaveSeqRef.current.clear();
      serverAnswersRef.current = new Map();
      setTest(null); setAttempt(null); setResumeAvailable(false); setAdmissionRequired(true); setPhase('prestart');
      return null;
    }
    if (!params.share && isCambridgeCohortDeniedError(caught)) {
      activeAttemptIdRef.current = null;
      serverAnswersGenerationRef.current += 1;
      questionSaveSeqRef.current.clear();
      serverAnswersRef.current = new Map();
      setTest(null); setAttempt(null); setResumeAvailable(false);
      setPasswordNeeded(false); setPasswordWrong(false);
      setCambridgeBlocked(true);
      setPhase('error');
      return null;
    }
    if (!params.share && caught?.status === 403 && roomOn) {
      // FR-022: the field is in the page; no window.prompt in the room.
      activeAttemptIdRef.current = null;
      serverAnswersGenerationRef.current += 1;
      questionSaveSeqRef.current.clear();
      serverAnswersRef.current = new Map();
      setTest(null); setAttempt(null); setResumeAvailable(false);
      setPasswordWrong(passwordTriedRef.current);
      setPasswordNeeded(true);
      setPhase('prestart');
      return null;
    }
    if (!params.share && caught?.status === 403) {
      const supplied = window.prompt('This test is locked. Enter the test password:');
      if (supplied?.trim()) {
        try { sessionStorage.setItem(`reading-pw:${params.testId}`, supplied.trim()); } catch {}
        try {
          return await boot();
        } catch (retryError) {
          caught = retryError;
        }
      }
    }
    setExpiredError(false);
    setError(params.share && [403, 404].includes(caught?.status)
      ? 'Liên kết chia sẻ này đã hết hạn hoặc không hợp lệ.'
      : 'Không tải được bài thi. Kiểm tra kết nối và thử lại.');
    setPhase('error');
    return null;
  }, [boot, params, roomOn]);

  useEffect(() => {
    if (!params || status === 'initial-loading') return;
    if (!params.share && status === 'signed-out') {
      window.location.replace('/login');
      return;
    }
    if (!params.share && status === 'signed-in' && user?.id) {
      if (ownerRef.current && ownerRef.current !== user.id) {
        window.location.reload();
        return;
      }
      ownerRef.current = user.id;
    }
    if (!params.share && status !== 'signed-in') return;
    // Shared attempts are owned by the anonymous capability, not the current
    // Supabase account. Keep their boot identity stable across cross-tab auth
    // changes so an active answer map cannot be replaced by a stale re-boot.
    const ownerKey = params.share ? 'share-capability' : user?.id || 'anon';
    const key = `${params.share || params.testId}:${params.classItem || ''}:${ownerKey}`;
    if (bootKeyRef.current === key) return;
    bootKeyRef.current = key;
    void bootWithRecovery();
  }, [bootWithRecovery, params, status, user?.id]);

  // FR-014/FR-035: the on-device copy is bound to the account (or the share capability) and the attempt.
  const copyScope = useMemo(() => attempt ? {
    surface: 'reading', ownerKey: params?.share ? 'share-capability' : user?.id || 'anon', attemptKey: attempt.attempt_id,
  } : null, [attempt, params?.share, user?.id]);
  const deviceStorage = useCallback((): Storage | null => {
    try { return window.localStorage; } catch { return null; }
  }, []);

  const saveAnswer = useCallback(async (qNum: number, value: string, options: { keepalive?: boolean; signal?: AbortSignal }) => {
    if (!attempt) return null;
    const path = `/api/reading/test/attempts/${encodeURIComponent(attempt.attempt_id)}/answers`;
    const body = { q_num: qNum, user_answer: value };
    const accessHeaders = params?.share ? anonHeaders() : undefined;
    return coreOperationRequest({
      accountId: params?.share ? null : user?.id, method: 'PATCH', path, input: body, slot: String(qNum),
      anonymousScope: params?.share ? anonymousReadingScope({ shareToken: params.share, capability: accessHeaders?.['X-Reading-Anon'] }) : null,
      acknowledged: (reply: any) => reply?.attempt_id === attempt.attempt_id && reply?.q_num === qNum,
    }, (headers: Record<string, string>) => window.api.patchWith(
      path,
      body,
      { ...accessHeaders, ...headers },
      { noRedirect: true, keepalive: !!options.keepalive, signal: options.signal },
    ));
  }, [anonHeaders, attempt, params?.share, user?.id]);

  const saveAnswerTracked = useCallback(async (qNum: number, value: string, options: { keepalive?: boolean; signal?: AbortSignal }) => {
    const attemptId = attempt?.attempt_id ?? null;
    const baselineGen = serverAnswersGenerationRef.current;
    const nextSeq = (questionSaveSeqRef.current.get(qNum) ?? 0) + 1;
    questionSaveSeqRef.current.set(qNum, nextSeq);
    const reply = await saveAnswer(qNum, value, options);
    if (
      attemptId
      && activeAttemptIdRef.current === attemptId
      && serverAnswersGenerationRef.current === baselineGen
      && questionSaveSeqRef.current.get(qNum) === nextSeq
      && reply?.attempt_id === attemptId
    ) {
      const nextServer = new Map(serverAnswersRef.current);
      if (value) nextServer.set(qNum, value); else nextServer.delete(qNum);
      serverAnswersRef.current = nextServer;
    }
    return reply;
  }, [attempt, saveAnswer]);

  /** Exam-room branch only: the same request, plus what the frame needs to know about the result (FR-014). */
  const saveAnswerRoom = useCallback(async (qNum: number, value: string, options: { keepalive?: boolean; signal?: AbortSignal }) => {
    if (!attempt) return null;
    // FR-015: a tab that gave up the write right sends nothing (no retry, no hidden-tab flush) and keeps
    // the answer in the device copy; it is sent again after the right comes back and the page was reloaded.
    if (guardedRef.current && !canWriteRef.current) {
      secureCopyRef.current?.();
      throw Object.assign(new Error('This tab no longer holds the write right.'), { status: 423 });
    }
    let reply: any;
    try {
      reply = await saveAnswerTracked(qNum, value, options);
    } catch (caught: any) {
      // The frame cannot see a 401 itself (0066 amendment), so say so (FR-014).
      if (caught?.status === 401) setSessionState('expired');
      throw caught;
    }
    setSessionState((current) => (current === 'expired' ? 'active' : current));
    setLastSavedAt(new Date());
    if (copyScope) removeAckedFromCopy(deviceStorage(), { ...copyScope, entries: [{ q: qNum, value }] });
    return reply;
  }, [attempt, copyScope, deviceStorage, saveAnswerTracked]);

  useEffect(() => {
    coordinatorRef.current?.dispose?.();
    if (!attempt || phase === 'results' || phase === 'sealed') return undefined;
    const innerSave = roomOn ? saveAnswerRoom : saveAnswerTracked;
    let signedOut = false;
    const save: typeof innerSave = async (qNum, value, options) => {
      try {
        const reply = await innerSave(qNum, value, options);
        signedOut = false;
        return reply;
      } catch (caught: any) {
        if (caught?.status === 401) signedOut = true;
        throw caught;
      }
    };
    const coordinator = createReadingSaveCoordinator({
      save,
      slowRetryMs: SLOW_RETRY_MS,
      canSlowRetry: () => !signedOut && !submittingRef.current && !collectionFrozenRef.current
        && phaseRef.current === 'inprogress' && submitOutcomeRef.current === 'idle'
        // The older page has no two-tab lock: while it is hidden the learner may be answering in
        // another tab, and a late send from here would put the old answer over the new one.
        && (guardedRef.current ? canWriteRef.current : document.visibilityState === 'visible')
        && closedAttemptIdRef.current !== attempt.attempt_id,
    });
    coordinator.seed(answersRef.current);
    const unsubscribe = coordinator.subscribe((snapshot: SaveState) => setSaveStates(new Map(snapshot)));
    coordinatorRef.current = coordinator;
    const flushPage = () => { void coordinator.flush({ keepalive: true }); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushPage(); else coordinator.retrySlowNow(); };
    const retryOnline = () => coordinator.retryFailed();
    window.addEventListener('pagehide', flushPage);
    window.addEventListener('online', retryOnline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      flushPage();
      unsubscribe();
      coordinator.dispose();
      window.removeEventListener('pagehide', flushPage);
      window.removeEventListener('online', retryOnline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [attempt?.attempt_id, phase === 'results' || phase === 'sealed', roomOn, saveAnswerRoom, saveAnswerTracked]);

  const enterAttempt = useCallback(async (nextAttempt: Attempt, restored: AnswerMap) => {
    if (nextAttempt.attempt_purpose === 'mock_delivery') {
      if (!nextAttempt.mock_sitting_id || (params?.sittingId && nextAttempt.mock_sitting_id !== params.sittingId)) throw new Error('Unable to confirm your Reading test session.');
    } else if (params?.sittingId) {
      // RouteScriptChain loads the legacy bridge independently from React
      // hydration.  A one-shot lookup here used to let the native player win
      // that race: the learner could answer every question, but the attempt was
      // never linked to the mock sitting and the collection sweep treated the
      // Reading paper as missing.  A mock attempt is not usable until the
      // fail-closed attach has completed.
      const hookReady = await whenGlobalReady(
        () => typeof (window as any).MockHook?.attach === 'function',
        'window.MockHook.attach (Reading mock)',
      );
      if (!hookReady) throw new Error('Unable to connect Reading to your test session.');
      await (window as any).MockHook.attach('reading', nextAttempt.attempt_id);
    }
    answersRef.current = restored;
    setAnswers(new Map(restored));
    setResult(null);
    setExpiredError(false);
    setSubmitOpen(false);
    setSubmitOutcome('idle');
    setMockFlushed(false);
    submittingRef.current = false;
    autoSubmittedRef.current = false;
    endTimeCheck();
    writeRightSeqRef.current += 1;
    updateClockRefreshState('idle');
    if (activeAttemptIdRef.current !== nextAttempt.attempt_id) {
      if (activeAttemptIdRef.current) setReplacedAttemptId(activeAttemptIdRef.current);
      activeAttemptIdRef.current = nextAttempt.attempt_id;
      serverAnswersGenerationRef.current += 1;
      questionSaveSeqRef.current.clear();
    }
    if (closedAttemptIdRef.current && closedAttemptIdRef.current !== nextAttempt.attempt_id) {
      closedAttemptIdRef.current = null;
      setClosedAttemptId(null);
    }
    setAttempt(nextAttempt);
    setResumeAvailable(false);
    setRemaining(readingRemainingSeconds(nextAttempt.started_at, nextAttempt.time_limit_minutes, Date.now(), clockOffsetMsRef.current));
    setPhase('inprogress');
  }, [params?.sittingId]);

  /**
   * Set when a new-attempt start ended `'unreachable'` (H81): neither the start nor the read-back got an answer,
   * so the server may already have replaced the attempt held here. Until the server has been read again, this
   * attempt is unverified and must not be entered for writing.
   */
  const unverifiedAttemptRef = useRef(false);
  const resume = useCallback(() => {
    if (!attempt) return;
    const run = async () => {
      // The Exam Room tab guard already reloads the attempt before granting write access; if the guard is
      // unsupported, onWriteRightChange reloads once before opening writes.
      const needsClockRefresh = !guarded && !params?.mockEmbed && !params?.adminPreview && slowBootUnsampledRef.current;
      if (unverifiedAttemptRef.current || needsClockRefresh) {
        // Read the canonical attempt first; an unreadable server throws into the "Unable to resume" screen below
        // (with Retry), so the learner never writes into an attempt the server may have closed. Answers come from
        // the server's rows, never from the attempt held before. Also refreshes an unsampled slow (>5s) initial boot.
        const live = await boot() as { inProgress?: (Attempt & { answers: any[] }) | null } | undefined;
        slowBootUnsampledRef.current = false;
        if (!live) return;
        unverifiedAttemptRef.current = false;
        if (!live.inProgress) return; // boot left the prestart screen for the server's state (no attempt to resume)
        await enterAttempt(live.inProgress, answersFromRows(live.inProgress.answers));
        return;
      }
      if (!guarded) slowBootUnsampledRef.current = false;
      await enterAttempt(attempt, answersRef.current);
    };
    void run().catch(() => {
      setError('Không thể tiếp tục bài thi. Kiểm tra kết nối và thử lại.');
      setPhase('error');
    });
  }, [attempt, boot, enterAttempt, guarded, params?.adminPreview, params?.mockEmbed]);

  // FR-005: an attempt past its submit deadline can no longer be sent, so its device copy goes (once per attempt).
  const overdueClearedRef = useRef<string | null>(null);
  useEffect(() => {
    if (phase !== 'prestart' || !resumeAvailable || attempt?.submit_deadline_passed !== true || !copyScope) return;
    if (overdueClearedRef.current === attempt.attempt_id) return;
    overdueClearedRef.current = attempt.attempt_id;
    clearLocalCopy(deviceStorage(), copyScope);
  }, [attempt, copyScope, deviceStorage, phase, resumeAvailable]);

  // D-1245: another open attempt at this test, which a start closes or is refused for.
  const plan = useMemo(() => startPlan(otherAttempt, { classItem: params?.classItem, changed: askAgain > 0 }), [askAgain, otherAttempt, params?.classItem]);
  const startWarning = startOverWarning(resumeAvailable ? attempt : null, params?.classItem, plan, askAgain > 0);
  // What the start screen shows of the attempt it offers to continue.
  const resumedWork = useMemo(() => (resumeAvailable && attempt
    ? { attempt_id: attempt.attempt_id, answered: answeredRows((attempt as { answers?: unknown }).answers) } : null), [attempt, resumeAvailable]);
  const showBlocked = useCallback((message: string, link: { href: string; label: string }) => {
    setExpiredError(false);
    setError(message);
    setErrorLinks([link, { href: params?.classItem ? '/course/assigned' : readingLibraryHref(params?.from, params?.sittingId), label: '← Back' }]);
    setPhase('error');
  }, [params?.classItem, params?.from, params?.sittingId]);

  /**
   * `previousId` is the attempt shown now, used to tell "still the old one" from "replaced" when a reply is lost.
   * `keepScreen` (the "Start a new attempt" box over a running attempt, H64): nothing is replaced on screen until
   * the server has acknowledged the new attempt. A failure before that returns `false` and leaves the current
   * attempt, the screen and its box in place; the box says so. Returns `true` once the new attempt is entered.
   * Returns `'unreachable'` when the start failed AND the server could not be read back either, both for lack of a
   * connection (no HTTP status): nothing is known, the old attempt has not been left, so the box stays open with a
   * neutral message instead of the "Unable to start" screen (H81).
   */
  const startFresh = useCallback(async (opts?: { keepScreen?: boolean; previousId?: string; forceFresh?: boolean }): Promise<StartOutcome> => {
    if (!params) return false;
    const keepScreen = opts?.keepScreen === true;
    const previousId = opts?.previousId;
    const freshIntent = opts?.forceFresh === true || resumeAvailable;
    let created = false;
    setAskAgain(0);
    if (!keepScreen) setPhase('loading');
    try {
      let response: any;
      if (params.share) {
        const path = `/api/reading/test/share/${encodeURIComponent(params.share)}/attempts`;
        const accessHeaders = anonHeaders();
        response = await coreOperationRequest({
          accountId: null, method: 'POST', path, input: READING_RENDERER_AFFINITY_PROTOCOL, fresh: freshIntent,
          anonymousScope: anonymousReadingScope({ shareToken: params.share, capability: accessHeaders?.['X-Reading-Anon'], starting: true }),
          acknowledged: (reply: any) => typeof reply?.attempt_id === 'string' && typeof reply?.anon_id === 'string',
        }, async (headers: Record<string, string>) => {
          const sentAt = Date.now();
          const reply = await window.api.postWith<Attempt>(path, READING_RENDERER_AFFINITY_PROTOCOL, { ...accessHeaders, ...headers }, { noRedirect: true });
          const receivedAt = Date.now();
          recordClockSample(reply?.server_now, sentAt, receivedAt);
          return reply;
        });
        if (response?.anon_id) {
          try { localStorage.setItem(`reading-anon:${params.share}`, response.anon_id); } catch {}
        }
      } else {
        const path = queryWithClassItem(`/api/reading/test/${encodeURIComponent(params.testId!)}/attempts`, params.classItem);
        const body = { ...READING_RENDERER_AFFINITY_PROTOCOL, purpose: params.sittingId || admissionRequired ? 'mock_delivery' : params.classItem ? 'assigned_practice' : 'practice', ...(params.sittingId ? { mock_sitting_id: params.sittingId } : {}),
          ...(params.sittingId || admissionRequired ? {} : { agreed_to_close: agreedToClose(otherAttempt, resumedWork) }) };
        response = await coreOperationRequest({
          accountId: user?.id, method: 'POST', path, input: body, fresh: freshIntent,
          acknowledged: (reply: any) => typeof reply?.attempt_id === 'string' && !!reply.attempt_id,
        }, async (headers: Record<string, string>) => {
          const sentAt = Date.now();
          const reply = await window.api.postWith<Attempt>(path, body, { ...passwordHeaders(), ...headers });
          const receivedAt = Date.now();
          recordClockSample(reply?.server_now, sentAt, receivedAt);
          return reply;
        });
      }
      created = true;
      if (keepScreen) setPhase('loading');
      const confirmed = await boot();
      if (!confirmed?.inProgress || confirmed.inProgress.attempt_id !== String(response.attempt_id)) {
        throw new Error('Unable to confirm the new attempt.');
      }
      await enterAttempt(confirmed.inProgress, answersFromRows(confirmed.inProgress.answers));
      return true;
    } catch (caught: any) {
      if (!params.share && caught?.status === 409 && caught?.detail?.reason === 'mock_attempt_open') {
        const refused = startPlan({ source: 'mock', answered: null, closable: false, class_item: null }, { classItem: params.classItem });
        if (refused?.kind === 'blocked') showBlocked(refused.message, refused.link);
        return false;
      }
      if (!params.share && refusedStart(caught, null)) {
        try {
          const live = await boot() as { inProgress?: { attempt_id: string } | null } | undefined;
          const more = refusedStart(caught, live?.inProgress?.attempt_id)?.other;
          if (more) setOtherAttempt(more);
          setAskAgain(1);
          return 'changed';
        } catch { /* the error screen below reads the server again on Retry */ }
      }
      if (keepScreen && !created) {
        // Not acknowledged is not "not done": the request may have reached the server and only its reply been
        // lost, which already replaced the old attempt. Read the canonical attempt before saying it is still there.
        try {
          const live = await boot() as { inProgress?: (Attempt & { answers: any[] }) | null } | undefined;
          if (live?.inProgress?.attempt_id && live.inProgress.attempt_id === previousId) return false;
          if (live?.inProgress) {
            await enterAttempt(live.inProgress, answersFromRows(live.inProgress.answers));
            return true;
          }
        } catch (readError: any) {
          // No connection at all (neither reply carries an HTTP status): the page is still the old attempt's, so
          // do not replace it with the error screen. A reply with a status (4xx/5xx) keeps the error screen below.
          if (typeof caught?.status !== 'number' && typeof readError?.status !== 'number') return 'unreachable';
          /* unknown: the error screen below re-reads the server on Retry */
        }
      }
      const shareStartRateLimitMessage = 'Bạn đã mở bài đọc quá nhiều lần. Vui lòng thử lại sau 1 phút.';
      const detail = caught?.detail;
      setExpiredError(false);
      setError(params.share && caught?.status === 429 && detail?.error === 'rate_limit_exceeded'
        ? (typeof detail.message === 'string' && detail.message.trim() ? detail.message : shareStartRateLimitMessage)
        : startErrorMessage(created ? null : caught, params.classItem, 'Không thể bắt đầu bài thi. Kiểm tra kết nối và thử lại.'));
      setPhase('error');
      return false;
    }
  }, [admissionRequired, anonHeaders, boot, enterAttempt, otherAttempt, params, passwordHeaders, resumeAvailable, resumedWork, showBlocked, user?.id]);

  const startFreshIfAllowed = useCallback((opts?: { keepScreen?: boolean; previousId?: string; forceFresh?: boolean }): Promise<StartOutcome> => {
    if (isFullReadingEntry && !allowNarrowSectionEntry) return Promise.resolve(false);
    if (plan?.kind === 'blocked') { showBlocked(plan.message, plan.link); return Promise.resolve(false); }
    return startFresh(opts);
  }, [allowNarrowSectionEntry, isFullReadingEntry, plan, showBlocked, startFresh]);

  // The old page asks with the browser's own box; the room has a box of its own.
  const askThenStart = (onlyIfAsked = false) => {
    const question = plan?.kind === 'ask' ? `${plan.body} ${plan.title}`
      : plan || !resumeAvailable || (attempt?.submit_deadline_passed === true && !askAgain) ? ''
        : `Your current attempt will be discarded and replaced. ${startWarning ? `${startWarning} ` : ''}Start a new attempt?`;
    if (question ? window.confirm(question) : !onlyIfAsked) void startFreshIfAllowed();
  };
  const askThenStartRef = useRef(askThenStart);
  askThenStartRef.current = askThenStart;
  useEffect(() => { if (askAgain && !roomOn) askThenStartRef.current(true); }, [askAgain, roomOn]);

  const retryFromResult = useCallback(async () => {
    const loaded = await bootWithRecovery();
    const loadedFull = Boolean(
      !params?.classItem
      && !params?.adminPreview
      && loaded?.test?.test_type === 'full',
    );
    // An attempt opened meanwhile somewhere else: stay on the start screen, which asks.
    if (loaded && !loaded.inProgress && !startPlan(loaded.other, { classItem: params?.classItem }) && (!loadedFull || allowNarrowSectionEntry)) await startFresh();
  }, [allowNarrowSectionEntry, bootWithRecovery, params?.adminPreview, params?.classItem, startFresh]);

  useEffect(() => {
    if (phase !== 'prestart' || !params?.mockEmbed || autoEnteredMockRef.current) return;
    if (isFullReadingEntry && !canResumeOnPhone && !mockSectionPermitted && (phoneGate.decision !== 'allowed' || mockSectionChecking)) return;
    autoEnteredMockRef.current = true;
    if (resumeAvailable) resume(); else void startFreshIfAllowed();
  }, [canResumeOnPhone, isFullReadingEntry, mockSectionChecking, mockSectionPermitted, params?.mockEmbed, phase, phoneGate.decision, resume, resumeAvailable, startFreshIfAllowed]);

  const updateAnswer = useCallback((qNum: number, value: string) => {
    if (
      collectionFrozenRef.current
      || timeCheckRef.current
      || (guardedRef.current && !canWriteRef.current)
      || (activeAttemptIdRef.current && closedAttemptIdRef.current === activeAttemptIdRef.current)
    ) {
      return;
    }
    setCurrentQuestion(qNum);
    const next = new Map(answersRef.current);
    if (value) next.set(qNum, value); else next.delete(qNum);
    answersRef.current = next;
    setAnswers(next);
    coordinatorRef.current?.update(qNum, value);
  }, []);

  const toggleFlag = useCallback((qNum: number) => {
    if (collectionFrozenRef.current) return;
    if (phase !== 'inprogress') return;
    if (params?.adminPreview) {
      setPreviewFlags((previous) => {
        const next = new Set(previous);
        if (next.has(qNum)) next.delete(qNum); else next.add(qNum);
        return next;
      });
    } else flagApi.toggle(qNum);
  }, [flagApi.toggle, params?.adminPreview, phase]);

  const pastGrace = useCallback(() => !!attempt
    && Date.now() + clockOffsetMsRef.current > Date.parse(attempt.started_at) + (attempt.time_limit_minutes + 5) * 60_000, [attempt]);
  // A device clock that jumped is not believed until the server's time is read again: the count goes on from the last
  // sample, so a jump cannot end the paper early, also when that read keeps failing while a submit would get through.
  const secondsLeft = useCallback(() => (attempt
    ? readingRemainingSeconds(attempt.started_at, attempt.time_limit_minutes, clockWatch.jumped() ? clockWatch.steadyNow() : Date.now(), clockOffsetMsRef.current)
    : 0), [attempt, clockWatch]);

  /** FR-010: after an ambiguous reply the canonical attempt decides; a submitted one shows its stored result and is never POSTed again. */
  const recoverSubmitted = useCallback(async (): Promise<any | null> => {
    if (!attempt) return null;
    try {
      const review: any = await boundedExamSave((signal: AbortSignal) => window.api.getWith<any>(
        `/api/reading/test/attempts/${encodeURIComponent(attempt.attempt_id)}/review`,
        params?.share ? anonHeaders() : undefined, { noRedirect: true, signal },
      ), EXAM_READ_DEADLINE_MS);
      if (review?.status !== 'submitted') return null;
      return { ...review, per_question: Array.isArray(review.review) ? review.review : [] };
    } catch {
      return null;
    }
  }, [anonHeaders, attempt, params?.share]);

  /**
   * How an attempt that is no longer in progress ended. 409 with a code = submitted, still waiting for the confidence
   * step; 409 in words = never submitted. 403 is both "sealed" and "not yours", so like no answer it proves nothing.
   */
  const readClosedAttempt = useCallback(async (): Promise<'reviewable' | 'submitted' | 'unknown'> => {
    if (!attempt) return 'unknown';
    try {
      const review: any = await boundedExamSave((signal: AbortSignal) => window.api.getWith<any>(
        `/api/reading/test/attempts/${encodeURIComponent(attempt.attempt_id)}/review`,
        params?.share ? anonHeaders() : undefined, { noRedirect: true, signal },
      ), EXAM_READ_DEADLINE_MS);
      return review?.status === 'submitted' ? 'reviewable' : 'unknown';
    } catch (caught: any) {
      return caught?.status === 409 && typeof caught?.detail?.code === 'string' ? 'submitted' : 'unknown';
    }
  }, [anonHeaders, attempt, params?.share]);

  /**
   * Canonical state of this attempt, read from the boot payload without exposing review content (FR-010):
   * `in_progress` = the server still lists it as in progress (a submit may be sent), `not_in_progress` = it is not listed
   * (already submitted, held back by the confidence step or a sealed mock, or abandoned: never POST again),
   * `unknown` = the read itself failed (nothing is promised and nothing is sent).
   * `deadlinePassed` is the server's `submit_deadline_passed` of the attempt in progress (absent when not sent).
   * `sampled` = the reply also corrected the clock; without it the time left is still the old guess.
   * A read that gets no answer within `deadlineMs` is cancelled and counts as `unknown`.
   */
  const readAttemptState = useCallback(async (deadlineMs = EXAM_READ_DEADLINE_MS): Promise<AttemptReading> => {
    if (!attempt || !params) return { state: 'unknown', sampled: false };
    try {
      const path = params.share
        ? `/api/reading/test/share/${encodeURIComponent(params.share)}/boot`
        : queryWithClassItem(`/api/reading/test/${encodeURIComponent(params.testId!)}/boot`, params.classItem, params.sittingId);
      const sentAt = Date.now();
      const payload: any = await boundedExamSave((signal: AbortSignal) => window.api.getWith<any>(
        path, params.share ? anonHeaders() : passwordHeaders(), { noRedirect: true, signal },
      ), deadlineMs);
      const receivedAt = Date.now();
      const live = (normalizeReadingBoot(payload, params.testId) as { inProgress: Attempt | null }).inProgress;
      if (live?.attempt_id !== attempt.attempt_id) return { state: 'not_in_progress', sampled: false };
      recordClockSample(live.server_now, sentAt, receivedAt);
      return {
        state: 'in_progress',
        deadlinePassed: typeof live.submit_deadline_passed === 'boolean' ? live.submit_deadline_passed : undefined,
        sampled: hasUsableClockSample(live.server_now, sentAt, receivedAt),
      };
    } catch {
      return { state: 'unknown', sampled: false };
    }
  }, [anonHeaders, attempt, params, passwordHeaders, recordClockSample]);

  /** EXAM-IMAGE-LOAD-FAIL-1: a fresh address for one picture. A plain read of the paper; only the address is used. */
  const refreshImage = useCallback(async (qNum?: number): Promise<string | null> => {
    if (!params || !qNum) return null;
    const payload: any = await boundedExamSave((signal: AbortSignal) => (params.adminPreview
      ? window.api.getWith<any>(`/admin/reading/content/tests/${encodeURIComponent(params.testId!)}`, undefined, { noRedirect: true, signal })
      : window.api.getWith<any>(
        params.share
          ? `/api/reading/test/share/${encodeURIComponent(params.share)}/boot`
          : queryWithClassItem(`/api/reading/test/${encodeURIComponent(params.testId!)}/boot`, params.classItem, params.sittingId),
        params.share ? anonHeaders() : passwordHeaders(), { noRedirect: true, signal },
      )), EXAM_READ_DEADLINE_MS);
    const fresh = normalizeReadingBoot(params.adminPreview ? { test: payload, in_progress: null } : payload, params.testId) as { test: ReadingTest };
    return fresh.test.questions.find((question) => question.q_num === qNum)?.payload?.image_url || null;
  }, [anonHeaders, params, passwordHeaders]);
  const imageRoom = {
    refresh: refreshImage,
    closed: phase !== 'inprogress',
    scope: `${params?.share ? 'share' : user?.id || ''}:${attempt?.attempt_id || ''}:${currentPart}`,
  };

  // One clock read at a time; one that takes longer than the limit could not give a sample any more and counts as failed.
  const clockReadRef = useRef<Promise<AttemptReading> | null>(null);
  const clockRetryRef = useRef({ wanted: false, at: 0, delay: CLOCK_READ_LIMIT_MS });
  const readClock = useCallback((): Promise<AttemptReading> => {
    if (clockReadRef.current) return clockReadRef.current;
    const reading = readAttemptState(CLOCK_READ_LIMIT_MS).then((value) => {
      clockReadRef.current = null;
      const retry = clockRetryRef.current;
      retry.wanted = retry.wanted && !value.sampled;
      // A failed read is tried again after 5 seconds. A reply without a usable time would only repeat itself, and it
      // carries the whole paper, so those are spaced out.
      retry.delay = value.sampled || value.state === 'unknown' ? CLOCK_READ_LIMIT_MS : Math.min(60_000, retry.delay * 2);
      retry.at = value.sampled ? 0 : performance.now() + retry.delay;
      return value;
    });
    clockReadRef.current = reading;
    return reading;
  }, [readAttemptState]);

  /** The device clock jumped (or the page asked for it): read the server's time again and show it. */
  const correctClock = useCallback(() => {
    if (clockReadRef.current || performance.now() < clockRetryRef.current.at) return;
    if (!clockRetryRef.current.wanted && !clockWatch.jumped()) return;
    void readClock().then((reading) => {
      if (reading.sampled && activeAttemptIdRef.current === attempt?.attempt_id) setRemaining(secondsLeft());
    });
  }, [attempt?.attempt_id, clockWatch, readClock, secondsLeft]);

  /** The server says there is time left: the paper opens again and the real end submits as usual. */
  const reopenPaper = useCallback(() => {
    autoSubmittedRef.current = false;
    setRemaining(secondsLeft());
    setSubmitOutcome('idle');
  }, [secondsLeft]);

  const submit = useCallback(async () => {
    if (!attempt || submittingRef.current || phase === 'submitting' || phase === 'results' || phase === 'sealed') return;
    submittingRef.current = true;
    endTimeCheck();
    setSubmitOpen(false);
    setSubmitNotice(null);
    setExpiredError(false);
    setPhase('submitting');
    try {
      await Promise.all([coordinatorRef.current?.flush?.(), flagApi.flush()]);
      const body = {
        answers: readingSubmitAnswers({
          coordinator: coordinatorRef.current,
          answers: answersRef.current,
          serverAnswers: serverAnswersRef.current,
        }),
      };
      const path = `/api/reading/test/attempts/${encodeURIComponent(attempt.attempt_id)}/submit`;
      const accessHeaders = params?.share ? anonHeaders() : undefined;
      const response = await coreOperationRequest({
        accountId: params?.share ? null : user?.id, method: 'POST', path, input: body,
        anonymousScope: params?.share ? anonymousReadingScope({ shareToken: params.share, capability: accessHeaders?.['X-Reading-Anon'] }) : null,
        acknowledged: (reply: any) => reply?.attempt_id === attempt.attempt_id || (reply?.received === true && reply?.sealed === true),
      }, (headers: Record<string, string>) => boundedExamSave((signal: AbortSignal) => window.api.postWith(
        path, body, { ...accessHeaders, ...headers }, { noRedirect: !!params?.share, signal },
      ), EXAM_SUBMIT_DEADLINE_MS));
      setSubmitNotice(null);
      const hook = (window as any).MockHook;
      if (hook?.isSealedResponse?.(response)) {
        setPhase('sealed');
        if (!params?.mockEmbed) hook.showSealedAndReturn('reading');
        return;
      }
      if (response?.post_test_capture_required) {
        setResult(response);
        setPhase('capture');
        return;
      }
      setResult(response);
      setPhase('results');
    } catch (caught: any) {
      const isReimportCode = caught?.detail?.error_code === READING_REIMPORT_IN_PROGRESS_CODE;
      const isReimport503 =
        caught?.status === 503
        || isReimportCode;
      // READING-MANUAL-SUBMIT-RECOVER-1: unless the server said the paper is being re-imported (it did not take the
      // submit), a lost or failed reply may hide a stored submit. One GET; only this attempt's stored result counts.
      const stored = isReimportCode ? null : await recoverSubmitted();
      if (stored && stored.attempt_id === attempt.attempt_id) {
        setSubmitNotice(null);
        setExpiredError(false);
        setResult(stored);
        setPhase('results');
        return;
      }
      if (isReimport503) {
        if (secondsLeft() === 0) {
          autoSubmittedRef.current = true;
        }
        const rawDetailMessage = typeof caught?.detail?.message === 'string' ? caught.detail.message.trim() : '';
        const rawErrorMessage =
          typeof caught?.message === 'string' && caught.message.trim() && !/^HTTP\s+503$/i.test(caught.message.trim())
            ? caught.message.trim()
            : '';
        setSubmitNotice(rawDetailMessage || rawErrorMessage || READING_REIMPORT_503_FALLBACK);
        setPhase('inprogress');
        return;
      }
      if (caught?.status === 422 && (pastGrace() || clockWatch.jumped())) {
        const live = await readAttemptState();
        if (live.state === 'in_progress' && live.deadlinePassed === true) {
          setExpiredError(true);
          setError('Bài này đã hết giờ trước khi được nộp nên không có điểm.');
          setPhase('error');
          return;
        }
      }
      setExpiredError(false);
      setError('Không thể nộp bài. Kiểm tra kết nối và thử lại.');
      setPhase('error');
    } finally {
      submittingRef.current = false;
    }
  }, [flagApi.flush, anonHeaders, attempt, clockWatch, endTimeCheck, params?.mockEmbed, params?.share, pastGrace, phase, readAttemptState, recoverSubmitted, secondsLeft, user?.id]);

  // ---- EXAMREAD-0067 exam-room branch: every request below is the one the legacy branch sends. ----

  const submitRoom = useCallback(async (auto: boolean) => {
    // A tab that may not write must not submit its stale copy of the answers (it would overlay the writer's newer ones).
    if (
      !attempt
      || submittingRef.current
      || phase === 'results'
      || phase === 'sealed'
      || (guardedRef.current && !canWriteRef.current)
      || closedAttemptIdRef.current === attempt.attempt_id
    ) {
      return;
    }
    submittingRef.current = true;
    endTimeCheck();
    if (auto) setSubmitOutcome('submitting');
    try {
      await Promise.all([coordinatorRef.current?.flush?.(), flagApi.flush()]);
      const body = {
        answers: readingSubmitAnswers({
          coordinator: coordinatorRef.current,
          answers: answersRef.current,
          serverAnswers: serverAnswersRef.current,
        }),
      };
      const path = `/api/reading/test/attempts/${encodeURIComponent(attempt.attempt_id)}/submit`;
      const accessHeaders = params?.share ? anonHeaders() : undefined;
      const response = await coreOperationRequest({
        accountId: params?.share ? null : user?.id, method: 'POST', path, input: body,
        anonymousScope: params?.share ? anonymousReadingScope({ shareToken: params.share, capability: accessHeaders?.['X-Reading-Anon'] }) : null,
        acknowledged: (reply: any) => reply?.attempt_id === attempt.attempt_id || (reply?.received === true && reply?.sealed === true),
      }, (headers: Record<string, string>) => boundedExamSave((signal: AbortSignal) => window.api.postWith(
        path, body, { ...accessHeaders, ...headers }, { noRedirect: true, signal },
      ), EXAM_SUBMIT_DEADLINE_MS));
      setSubmitOutcome('confirmed');
      const hook = (window as any).MockHook;
      if (hook?.isSealedResponse?.(response)) {
        setPhase('sealed');
        if (!params?.mockEmbed) hook.showSealedAndReturn('reading');
        return;
      }
      setResult(response);
      setPhase(response?.post_test_capture_required ? 'capture' : 'results');
    } catch (caught: any) {
      // FR-010: nothing is promised that the server has not confirmed.
      if (caught?.status === 401) setSessionState('expired');
      const stored = await recoverSubmitted();
      if (stored) {
        setSubmitOutcome('confirmed');
        setResult(stored);
        setPhase('results');
        return;
      }
      if (caught?.status === 422 && (pastGrace() || clockWatch.jumped())) {
        // "No score" is only said once the server confirms the attempt is still in progress; a submitted attempt held back
        // (confidence step, sealed mock) or an unverifiable one stays "not confirmed".
        const live = await readAttemptState();
        // Only the server's own `submit_deadline_passed === true` (FR-005) allows "no score" and removing the device copy:
        // a missing field (older API during a rollout), `false` or a failed read keeps the copy and says "not confirmed".
        if (live.state === 'in_progress' && live.deadlinePassed === true) {
          // FR-021: nothing can be sent any more, so the device copy goes.
          if (copyScope) clearLocalCopy(deviceStorage(), copyScope);
          closedAttemptIdRef.current = attempt.attempt_id;
          setClosedAttemptId(attempt.attempt_id);
          setSubmitOutcome('expired_unsubmitted');
        } else {
          if (live.state === 'not_in_progress') {
            closedAttemptIdRef.current = attempt.attempt_id;
            setClosedAttemptId(attempt.attempt_id);
          }
          setSubmitOutcome('unconfirmed_manual');
        }
        return;
      }
      // After a clock jump the grace period cannot be judged from this device: the retry asks the server first.
      if (auto) { setSubmitOutcome(pastGrace() && !clockWatch.jumped() ? 'unconfirmed_manual' : 'unconfirmed'); return; }
      throw caught;
    } finally {
      submittingRef.current = false;
    }
  }, [anonHeaders, attempt, clockWatch, copyScope, deviceStorage, endTimeCheck, flagApi.flush, params?.mockEmbed, params?.share, pastGrace, phase, readAttemptState, recoverSubmitted, user?.id]);

  // The latest render's submit: the question below outlives the render that asked it.
  const sendRef = useRef<() => void>(() => {});
  sendRef.current = () => { void (roomOn ? submitRoom(true) : submit()); };
  /**
   * Time is up by `secondsLeft`, which a jump of the device clock does not move. The server is still asked first: with
   * time left the paper opens again; with none left, or without an answer within the limit, the submit goes out.
   */
  const submitAtTimeUp = useCallback(async () => {
    if (!attempt || submittingRef.current || timeCheckRef.current) return;
    const question = {};
    timeCheckRef.current = question;
    setTimeChecking(true);
    const reading = await readClock();
    if (timeCheckRef.current !== question) return;
    endTimeCheck();
    if (activeAttemptIdRef.current !== attempt.attempt_id) return;
    if (guardedRef.current && !canWriteRef.current) {
      autoSubmittedRef.current = false;
      setSubmitOutcome((current) => (current === 'submitting' ? 'unconfirmed_manual' : current));
      return;
    }
    if (reading.sampled && secondsLeft() > TIME_UP_TOLERANCE_S) { reopenPaper(); return; }
    sendRef.current();
  }, [attempt, endTimeCheck, readClock, reopenPaper, secondsLeft]);
  /** "Try again" after an automatic submit that was not confirmed: it rescues that submit, so the time is asked first too. */
  const retryAtTimeUp = useCallback(() => {
    if (!attempt || submittingRef.current || timeCheckRef.current
      || (guardedRef.current && !canWriteRef.current) || closedAttemptIdRef.current === attempt.attempt_id) return;
    setSubmitOutcome('submitting');
    void submitAtTimeUp();
  }, [attempt, submitAtTimeUp]);

  // FR-010: an unconfirmed automatic submit is sent again at most AUTO_SUBMIT_RETRY_LIMIT times (timer and `online`
  // counted together), then `unconfirmed_manual`. Before each try the canonical attempt decides: a submitted one shows
  // its stored result and is never POSTed again.
  const retryCountRef = useRef(0);
  const retryBusyRef = useRef(false);
  // The live retry of the effect below (null while no automatic submit is waiting) and whether the network came back
  // at a moment nobody was listening: during the 'submitting' state or between a render and its effects (FR-010).
  const retryNowRef = useRef<(() => void) | null>(null);
  const onlineMissedRef = useRef(false);
  const submitOutcomeRef = useRef(submitOutcome);
  submitOutcomeRef.current = submitOutcome;
  useEffect(() => {
    if (!roomOn) return undefined;
    const onOnline = () => {
      if (retryNowRef.current) retryNowRef.current();
      else if (submitOutcomeRef.current === 'unconfirmed' || submitOutcomeRef.current === 'submitting') onlineMissedRef.current = true;
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [roomOn]);
  useEffect(() => {
    // The count survives the 'submitting' state a retry itself sets; any other outcome starts a new sequence.
    if (!roomOn || (submitOutcome !== 'unconfirmed' && submitOutcome !== 'submitting')) { retryCountRef.current = 0; return undefined; }
    if (submitOutcome === 'submitting') return undefined;
    const retry = async () => {
      onlineMissedRef.current = false;
      if (retryBusyRef.current) return;
      retryBusyRef.current = true;
      try {
        if ((pastGrace() && !clockWatch.jumped()) || retryCountRef.current >= AUTO_SUBMIT_RETRY_LIMIT) { setSubmitOutcome('unconfirmed_manual'); return; }
        const stored = await recoverSubmitted();
        if (stored) {
          setSubmitOutcome('confirmed');
          setResult(stored);
          setPhase('results');
          return;
        }
        // /review can withhold a committed result (confidence step, sealed mock), so a null above proves nothing:
        // only a server that still lists the attempt as in progress allows another POST.
        const { state, sampled } = await readAttemptState();
        if (state === 'not_in_progress') {
          if (attempt?.attempt_id) {
            closedAttemptIdRef.current = attempt.attempt_id;
            setClosedAttemptId(attempt.attempt_id);
          }
          setSubmitOutcome('unconfirmed_manual');
          return;
        }
        // Offline or a failed read sends nothing and costs no try: the submit is queued until the network returns
        // (FR-010), bounded by the grace period above. Only a POST that is really sent counts toward the limit.
        if (state === 'unknown') return;
        if (sampled && secondsLeft() > TIME_UP_TOLERANCE_S) { reopenPaper(); return; }
        if (sampled && pastGrace()) { setSubmitOutcome('unconfirmed_manual'); return; }
        retryCountRef.current += 1;
        await submitRoom(true);
        if (retryCountRef.current >= AUTO_SUBMIT_RETRY_LIMIT) setSubmitOutcome((current) => (current === 'unconfirmed' ? 'unconfirmed_manual' : current));
      } catch { /* submitRoom(true) reports through submitOutcome */ } finally {
        retryBusyRef.current = false;
      }
    };
    const id = window.setInterval(() => void retry(), 5000);
    retryNowRef.current = () => void retry();
    if (onlineMissedRef.current) void retry();
    return () => { window.clearInterval(id); retryNowRef.current = null; };
  }, [attempt?.attempt_id, clockWatch, pastGrace, readAttemptState, recoverSubmitted, reopenPaper, roomOn, secondsLeft, submitOutcome, submitRoom]);

  const flushRoom = useCallback(async () => {
    try { await Promise.all([coordinatorRef.current?.flush?.(), flagApi.flush()]); } catch { /* counted below */ }
    return { unsaved: coordinatorRef.current?.snapshot?.().size ?? 0 };
  }, [flagApi.flush]);

  /** FR-014: writes every unsaved answer into the device copy and reads it back. */
  const secureCopy = useCallback(() => {
    if (!copyScope || !attempt) return false;
    const pending = coordinatorRef.current?.snapshot?.() as Map<number, string> | undefined;
    if (!pending?.size) return true;
    const answersToKeep: Record<string, { value: string; baseValue: string }> = {};
    for (const qNum of pending.keys()) {
      answersToKeep[String(qNum)] = { value: answersRef.current.get(qNum) || '', baseValue: serverAnswersRef.current.get(qNum) || '' };
    }
    const serverDeadline = Date.parse(attempt.started_at) + attempt.time_limit_minutes * 60_000;
    return writeLocalCopy(deviceStorage(), {
      ...copyScope,
      answers: answersToKeep,
      expiresAt: localCopyExpiry({
        deadline: Number.isFinite(serverDeadline) ? serverDeadline - clockOffsetMsRef.current : null,
      }),
    });
  }, [attempt, copyScope, deviceStorage]);

  secureCopyRef.current = secureCopy;

  // FR-014: leaving the page (reload, closed tab) while an answer is not on the server yet,
  // e.g. offline, keeps it on this device; "Continue" compares it with the server and sends it.
  useEffect(() => {
    if (!roomOn || phase === 'results' || phase === 'sealed') return undefined;
    const keepCopy = () => { secureCopyRef.current?.(); };
    window.addEventListener('pagehide', keepCopy);
    return () => window.removeEventListener('pagehide', keepCopy);
  }, [phase, roomOn]);

  // FR-015: answers that failed while this tab was read-only are retried once it is the writer again
  // (the frame reads the attempt from the server first, `reloadFromServer`).
  useEffect(() => {
    if (roomOn && canWrite) coordinatorRef.current?.retryFailed?.();
  }, [canWrite, roomOn]);

  /** FR-015: the attempt is read again from the server once this tab holds the write right. */
  const reloadFromServer = useCallback(async () => {
    if (!attempt || !params || params.adminPreview) {
      slowBootUnsampledRef.current = false;
      return;
    }
    const path = params.share
      ? `/api/reading/test/share/${encodeURIComponent(params.share)}/boot`
      : queryWithClassItem(`/api/reading/test/${encodeURIComponent(params.testId!)}/boot`, params.classItem, params.sittingId);
    // noRedirect: a 401 here must keep the learner in the room (sign-in recovery), never bounce to /login.
    let payload: any;
    let receivedAt: number;
    const sentAt = Date.now();
    try {
      payload = await window.api.getWith<any>(path, params.share ? anonHeaders() : passwordHeaders(), { noRedirect: true });
      receivedAt = Date.now();
    } catch (caught: any) {
      if (caught?.status === 401) setSessionState('expired');
      throw caught;
    }
    slowBootUnsampledRef.current = false;
    setSessionState((current) => (current === 'expired' ? 'active' : current));
    const fresh = (normalizeReadingBoot(payload, params.testId) as { inProgress: (Attempt & { answers: any[] }) | null }).inProgress;
    if (activeAttemptIdRef.current !== attempt.attempt_id) return;
    if (!fresh || fresh.attempt_id !== attempt.attempt_id) {
      closedAttemptIdRef.current = attempt.attempt_id;
      canWriteRef.current = false;
      setClosedAttemptId(attempt.attempt_id);
      setCanWrite(false);
      const how = await readClosedAttempt();
      // This tab's own submit reports for itself, and the learner may have moved on meanwhile.
      if (activeAttemptIdRef.current !== attempt.attempt_id || submittingRef.current
        || phaseRef.current !== 'inprogress' || submitOutcomeRef.current !== 'idle') return;
      setClosedElsewhere({ attemptId: attempt.attempt_id, how });
      return;
    }
    recordClockSample(fresh.server_now, sentAt, receivedAt);
    if (!params?.mockEmbed) {
      setRemaining(readingRemainingSeconds(fresh.started_at, fresh.time_limit_minutes, Date.now(), clockOffsetMsRef.current));
    }
    const server = answersFromRows(fresh.answers);
    const unsaved = coordinatorRef.current?.snapshot?.() as Map<number, unknown> | undefined;
    // Queued answers stay queued (the coordinator is not re-seeded); one that another tab changed meanwhile loses to the server.
    const { answers: next, discard } = reconcileReadingReload({
      server, base: serverAnswersRef.current, pending: unsaved?.keys() ?? [], local: answersRef.current,
    });
    for (const qNum of discard) coordinatorRef.current?.discard?.(qNum);
    serverAnswersGenerationRef.current += 1;
    questionSaveSeqRef.current.clear();
    serverAnswersRef.current = server;
    answersRef.current = next;
    setAnswers(next);
  }, [anonHeaders, attempt, params, passwordHeaders, readClosedAttempt, recordClockSample]);

  // FR-014: after sign-in again, the device copy is compared with the server by value (planLocalCopyReplay).
  useEffect(() => {
    if (!roomOn || !writeAllowed || phase !== 'inprogress' || !attempt || !copyScope || params?.adminPreview || replayedRef.current === attempt.attempt_id) return;
    replayedRef.current = attempt.attempt_id;
    const storage = deviceStorage();
    const copy = readLocalCopy(storage, copyScope);
    if (!copy) return;
    const server: Record<string, { value: string }> = {};
    for (const [qNum, value] of serverAnswersRef.current) server[String(qNum)] = { value };
    const plan = planLocalCopyReplay(copy, { open: true, answers: server });
    for (const item of plan.resend) updateAnswer(Number(item.q), String(item.value ?? ''));
    setAsk(plan.ask.map((item: any) => ({ qNum: Number(item.q), local: String(item.local ?? ''), saved: String(item.server ?? '') })));
    if (plan.drop.length) removeAckedFromCopy(storage, { ...copyScope, entries: plan.drop });
  }, [attempt, copyScope, deviceStorage, params?.adminPreview, phase, roomOn, updateAnswer, writeAllowed]);

  const runSlowBootCalibration = useCallback((seq = ++writeRightSeqRef.current) => {
    canWriteRef.current = false;
    setCanWrite(false);
    updateClockRefreshState('refreshing');
    void reloadFromServer().then(
      () => {
        if (writeRightSeqRef.current !== seq) return;
        updateClockRefreshState('idle');
        if (activeAttemptIdRef.current && closedAttemptIdRef.current === activeAttemptIdRef.current) {
          canWriteRef.current = false;
          setCanWrite(false);
          return;
        }
        canWriteRef.current = true;
        setCanWrite(true);
      },
      () => {
        if (writeRightSeqRef.current !== seq) return;
        slowBootUnsampledRef.current = true;
        canWriteRef.current = false;
        setCanWrite(false);
        updateClockRefreshState('failed');
      },
    );
  }, [reloadFromServer, updateClockRefreshState]);

  const onWriteRightChange = useCallback((next: boolean) => {
    const seq = ++writeRightSeqRef.current;
    if (next && (slowBootUnsampledRef.current || clockRefreshStateRef.current === 'failed')) {
      runSlowBootCalibration(seq);
      return;
    }
    if (!next && clockRefreshStateRef.current === 'refreshing') {
      updateClockRefreshState('idle');
    }
    if (next && activeAttemptIdRef.current && closedAttemptIdRef.current === activeAttemptIdRef.current) {
      canWriteRef.current = false;
      setCanWrite(false);
      return;
    }
    canWriteRef.current = next;
    setCanWrite(next);
  }, [runSlowBootCalibration, updateClockRefreshState]);

  const chooseAsk = useCallback((item: ReadingAskItem, choice: 'use-local' | 'keep-saved') => {
    if (choice === 'use-local') updateAnswer(item.qNum, item.local);
    else if (copyScope) removeAckedFromCopy(deviceStorage(), { ...copyScope, entries: [{ q: item.qNum, value: item.local }] });
    setAsk((current) => current.filter((entry) => entry.qNum !== item.qNum));
  }, [copyScope, deviceStorage, updateAnswer]);

  useEffect(() => {
    if (!params?.mockEmbed) return undefined;
    const handler = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin
          || event.source !== window.parent
          || event.data?.type !== 'mock-flush') return;
      // Freeze before reading the coordinator snapshot. Any edit handled before
      // this message is part of the flush; no edit handled after it can create
      // a new debounce behind the ACK that releases the server sweep.
      // `stay`: the learner only opened "Leave test" and may close it again, so
      // the answers are saved and the paper stays open.
      const stay = event.data?.stay === true;
      if (!stay) {
        collectionFrozenRef.current = true;
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        document.body.inert = true;
      }
      try { await flushForRoom(event.data?.resend === true); } catch {}
      const unsaved = coordinatorRef.current?.snapshot?.().size ?? saveStates.size;
      if (unsaved === 0 && !stay) setMockFlushed(true);
      if (event.source) {
        (event.source as WindowProxy).postMessage(
          { type: 'mock-flushed', section: 'reading', unsaved, ...(stay ? { stay } : {}) },
          window.location.origin,
        );
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [flushForRoom, params?.mockEmbed, saveStates.size]);

  useEffect(() => {
    if (phase !== 'inprogress' || !attempt || params?.mockEmbed || uncalibratedSlowBoot) return undefined;
    const tick = () => {
      const next = secondsLeft();
      setRemaining(next);
      correctClock();
      // A read-only tab waits: it submits only if it is promoted to writer after the time ran out.
      if (next === 0 && !autoSubmittedRef.current && !submittingRef.current && writeAllowed) {
        autoSubmittedRef.current = true;
        void submitAtTimeUp();
      }
    };
    tick();
    const interval = window.setInterval(tick, 1000);
    // Back from another tab, from sleep or from being offline: read the clock when it jumped or was not read lately.
    const onReturn = () => {
      if (document.visibilityState === 'hidden' || !(clockWatch.jumped() || clockWatch.stale())) return;
      clockRetryRef.current.wanted = true;
      clockRetryRef.current.at = 0;
      correctClock();
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('online', onReturn);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('online', onReturn);
    };
  }, [attempt, clockWatch, correctClock, params?.mockEmbed, phase, secondsLeft, submitAtTimeUp, uncalibratedSlowBoot, writeAllowed]);

  const passages = test?.passages || [];
  const currentPassage = passages.find((passage) => Number(passage.passage_order || 1) === currentPart) || passages[0] || null;
  const currentPassageKey = currentPassage
    ? (currentPassage.id != null && String(currentPassage.id).trim()
      ? String(currentPassage.id).trim()
      : String(currentPassage.passage_order || currentPart))
    : '';
  // Lifted into ReadingExamSession so rendered HTML and `activePassageHtml` commit atomically
  // in the exact same React render (zero 1-commit lag on first mouseUp after passage switch).
  // Empty while the plain version is on screen: highlights and notes are stored with the length of the
  // full text, so taking them on the plain one would wipe what the learner has already marked.
  const activePassageHtml = usePassageMarkdown({
    markdown: ['inprogress', 'submitting'].includes(phase) && currentPassage ? (currentPassage.body_markdown || '') : '',
    scopeKey: ['inprogress', 'submitting'].includes(phase) ? currentPassageKey : '',
    scopeRef: passageScopeRef,
    where: 'Reading exam',
    format: formatPassageHtml,
  });
  const safeHighlightStorage = useCallback((): Storage | null => {
    try { return window.sessionStorage; } catch { return null; }
  }, []);
  const questions = (test?.questions || []).filter((question) => Number(question.passage_order || 1) === currentPart);
  const mockQuestionNumbers = useMemo(() => (test?.questions || []).map((question) => Number(question.q_num)), [test?.questions]);
  useMockEmbedAnswers({
    enabled: Boolean(params?.mockEmbed),
    section: 'reading',
    active: ['inprogress', 'submitting'].includes(phase),
    questionNumbers: mockQuestionNumbers,
    answers,
  });
  const questionRuns = readingDisplayQuestionRuns(questions) as Question[][];
  const unsavedFailed = [...saveStates.values()].filter((state) => state === 'failed').length;
  // One message at a time in the bar: answers that are not saved, then review marks that are not, then a save still running.
  const marksFailed = reviewFlagsFailed(flagApi);
  const unsavedRetrying = [...saveStates.values()].filter((state) => state === 'retrying').length;
  const unsavedPending = [...saveStates.values()].filter((state) => state === 'pending').length;
  const attemptFinished = readingAttemptFinished({ phase, submitOutcome, mockFlushed, closedAttemptId, attempt });
  // D-330: the normal surface asks before the tab closes or the page changes
  // while answers are still unsaved; the exam room keeps its own shell guard.
  useUnsavedAnswersLeaveGuard(
    phase === 'inprogress' && !roomOn && !params?.adminPreview && !attemptFinished
    && unsavedPending + unsavedRetrying + unsavedFailed > 0,
  );
  const total = test?.total_questions || test?.questions.length || 0;
  const backHref = params?.adminPreview ? '/admin/mock-exams#test-library' : readingLibraryHref(params?.from, params?.sittingId);

  // Only the ordinary palette's number, Next and Previous buttons pass `focusMode`.
  // Part labels and the exam room only scroll.
  const jumpToQuestion = (qNum: number, focusMode?: 'any' | 'text' | null) => {
    const target = (test?.questions || []).find((question) => question.q_num === qNum);
    if (!target) return;
    setCurrentQuestion(qNum);
    setCurrentPart(Number(target.passage_order || 1));
    if (jumpFrameRef.current != null) cancelAnimationFrame(jumpFrameRef.current);
    jumpFrameRef.current = requestAnimationFrame(() => {
      jumpFrameRef.current = null;
      document.getElementById(`q-${qNum}`)?.scrollIntoView?.({ block: 'center' });
      focusQuestionControl(questionFrame(qNum), qNum, focusMode);
    });
  };

  const moveQuestion = (offset: number, focusMode?: 'any' | 'text' | null) => {
    const ordered = test?.questions || [];
    const index = Math.max(0, ordered.findIndex((question) => question.q_num === currentQuestion));
    const next = ordered[index + offset];
    if (next) jumpToQuestion(next.q_num, focusMode);
  };

  const { scopes: noteScopes, change: changeNotes } = useReadingNotes({
    owner: params?.adminPreview ? 'preview' : attempt?.attempt_id ?? null,
    persist: !params?.adminPreview,
    finished: attemptFinished,
    active: roomOn && phase === 'inprogress',
    storage: safeHighlightStorage,
  });
  // Time up, submitting, or another tab holds the attempt: notes can be read, not changed.
  const notesReadOnly = !writeAllowed || phase !== 'inprogress' || submitOutcome !== 'idle'
    || (!params?.adminPreview && !params?.mockEmbed && !uncalibratedSlowBoot && remaining <= 0);

  const isHighlightAttemptClosed = Boolean(
    attempt?.attempt_id
    && (closedAttemptId === attempt.attempt_id || closedAttemptIdRef.current === attempt.attempt_id),
  );

  const persistHighlights = useCallback((nextStore: HighlightStore) => {
    const attemptId = attempt?.attempt_id ?? null;
    if (attemptId && (closedAttemptId === attemptId || closedAttemptIdRef.current === attemptId)) {
      return;
    }
    highlightStoreRef.current = nextStore;
    if (attemptId && !params?.adminPreview) {
      writeHighlightStore(safeHighlightStorage(), attemptId, nextStore);
    }
    setHighlightVersion((v) => v + 1);
  }, [attempt?.attempt_id, closedAttemptId, params?.adminPreview, safeHighlightStorage]);

  // Hydrate persisted offset-only highlights for the active attempt (F5 / resume).
  useEffect(() => {
    const attemptId = attempt?.attempt_id ?? null;
    if (!attemptId || params?.adminPreview || closedAttemptId === attemptId) {
      if (highlightLoadedAttemptRef.current !== null) {
        highlightLoadedAttemptRef.current = null;
        highlightStoreRef.current = {};
        setHighlightVersion((v) => v + 1);
      }
      return;
    }
    if (phase !== 'inprogress') return;
    if (highlightLoadedAttemptRef.current === attemptId) return;
    highlightLoadedAttemptRef.current = attemptId;
    highlightStoreRef.current = readHighlightStore(safeHighlightStorage(), attemptId);
    setHighlightVersion((v) => v + 1);
  }, [attempt?.attempt_id, closedAttemptId, params?.adminPreview, phase, safeHighlightStorage]);

  // D-242: single cleanup effect for `reading-hl:{attempt_id}` whenever leaving
  // `inprogress` to a submitted/replaced state (manual submit, auto-submit on timer expiry,
  // mockEmbed mock-flush with unsaved=0, attempt already submitted/overdue, or closed/replaced
  // by another tab or a new attempt). Never deletes active attempt on ordinary unmount/F5.
  useEffect(() => {
    const storage = safeHighlightStorage();
    const prevId = trackedHighlightAttemptRef.current;
    const currId = attempt?.attempt_id ?? null;
    const isCanonicalPhase =
      phase === 'prestart'
      || phase === 'inprogress'
      || phase === 'results'
      || phase === 'capture'
      || phase === 'sealed';

    if (replacedAttemptId) {
      clearReadingMarks(storage, replacedAttemptId);
      if (highlightLoadedAttemptRef.current === replacedAttemptId) {
        highlightLoadedAttemptRef.current = null;
        highlightStoreRef.current = {};
      }
      if (trackedHighlightAttemptRef.current === replacedAttemptId) {
        trackedHighlightAttemptRef.current = null;
      }
      setReplacedAttemptId(null);
    }

    if (prevId && prevId !== currId && isCanonicalPhase) {
      clearReadingMarks(storage, prevId);
      if (highlightLoadedAttemptRef.current === prevId) {
        highlightLoadedAttemptRef.current = null;
        highlightStoreRef.current = {};
      }
      trackedHighlightAttemptRef.current = null;
    }

    if (!currId) return;

    if (attemptFinished) {
      clearReadingMarks(storage, currId);
      highlightStoreRef.current = {};
      highlightRangesRef.current = [];
      highlightLoadedAttemptRef.current = null;
      trackedHighlightAttemptRef.current = null;
      try { (CSS as any).highlights?.delete?.('reading-highlight'); } catch {}
      setSelectionMenu(null);
      return;
    }

    if (phase === 'inprogress' || phase === 'prestart') {
      trackedHighlightAttemptRef.current = currId;
    }
  }, [attempt, attemptFinished, closedAttemptId, mockFlushed, phase, replacedAttemptId, safeHighlightStorage, submitOutcome]);

  // Rebuild CSS.highlights Ranges whenever passage, rendered HTML, or stored spans change.
  useEffect(() => {
    const registry = typeof CSS !== 'undefined' ? (CSS as any).highlights : null;
    const HighlightCtor = typeof window !== 'undefined' ? (window as any).Highlight : null;
    if (!registry || !HighlightCtor) return;
    if (phase !== 'inprogress' || !currentPassageKey || isHighlightAttemptClosed) {
      highlightRangesRef.current = [];
      registry.delete?.('reading-highlight');
      return;
    }

    const store = highlightStoreRef.current;
    let mutated = false;
    let nextStore = store;
    const ranges: Range[] = [];

    const pScopeKey = readingHighlightScopeKey('p', currentPassageKey);
    const pEntry = store[pScopeKey];
    if (pEntry && activePassageHtml && passageScopeRef.current) {
      const built = buildScopeRanges(passageScopeRef.current, pEntry);
      if (!built.valid) {
        nextStore = { ...nextStore };
        delete nextStore[pScopeKey];
        mutated = true;
      } else {
        ranges.push(...built.ranges);
      }
    }

    const qScopeKey = readingHighlightScopeKey('q', currentPassageKey);
    const qEntry = store[qScopeKey];
    if (qEntry && questionScopeRef.current) {
      const built = buildScopeRanges(questionScopeRef.current, qEntry);
      if (!built.valid) {
        nextStore = { ...nextStore };
        delete nextStore[qScopeKey];
        mutated = true;
      } else {
        ranges.push(...built.ranges);
      }
    }

    if (mutated) {
      highlightStoreRef.current = nextStore;
      if (attempt?.attempt_id && !params?.adminPreview) {
        writeHighlightStore(safeHighlightStorage(), attempt.attempt_id, nextStore);
      }
    }

    highlightRangesRef.current = ranges;
    if (ranges.length) {
      registry.set('reading-highlight', new HighlightCtor(...ranges));
    } else {
      registry.delete?.('reading-highlight');
    }
  }, [activePassageHtml, attempt?.attempt_id, currentPassageKey, highlightVersion, isHighlightAttemptClosed, params?.adminPreview, phase, roomOn, safeHighlightStorage, scopeMountVersion]);

  useEffect(() => {
    pendingHighlightRef.current = null;
    setSelectionMenu(null);
  }, [currentPassageKey]);

  useEffect(() => () => {
    try { (CSS as any).highlights?.delete?.('reading-highlight'); } catch {}
  }, []);

  const offerHighlight = (event: ReactMouseEvent<HTMLElement>) => {
    offerSelectionTools(event.currentTarget, { x: event.clientX, y: event.clientY + 10 });
  };

  const offerSelectionTools = (container: HTMLElement | null, at: { x: number; y: number }) => {
    const selection = window.getSelection();
    const canPaint = Boolean(typeof CSS !== 'undefined' && (CSS as any).highlights && (window as any).Highlight);
    // The room's notes do not need the highlight API (Safari before 17.2): only the highlight buttons do.
    if (isHighlightAttemptClosed || (!canPaint && !roomOn) || !selection || !currentPassageKey) {
      pendingHighlightRef.current = null;
      setSelectionMenu(null);
      return;
    }

    const passageEl = passageScopeRef.current;
    const questionEl = questionScopeRef.current;
    const hasNonCollapsed = !selection.isCollapsed && Boolean(selection.toString().trim()) && selection.rangeCount > 0;

    let scopeKind: 'p' | 'q' | null = null;
    let scopeRoot: HTMLElement | null = null;
    let pendingSpan: HighlightSpan | null = null;

    if (hasNonCollapsed) {
      const range = selection.getRangeAt(0);
      if (container && !container.contains(range.commonAncestorContainer)) {
        pendingHighlightRef.current = null;
        setSelectionMenu(null);
        return;
      }
      if (passageEl && passageEl.contains(range.startContainer) && passageEl.contains(range.endContainer)) {
        scopeKind = 'p';
        scopeRoot = passageEl;
      } else if (questionEl && questionEl.contains(range.startContainer) && questionEl.contains(range.endContainer)) {
        scopeKind = 'q';
        scopeRoot = questionEl;
      } else {
        // Cross-scope selection (spans passage and questions or outside both): ignore.
        pendingHighlightRef.current = null;
        setSelectionMenu(null);
        return;
      }
      if (scopeKind === 'p' && !activePassageHtml) {
        pendingHighlightRef.current = null;
        setSelectionMenu(null);
        return;
      }
      pendingSpan = rangeToOffsets(scopeRoot, range);
    } else if (selection.anchorNode) {
      if (passageEl && passageEl.contains(selection.anchorNode)) {
        scopeKind = 'p';
        scopeRoot = passageEl;
      } else if (questionEl && questionEl.contains(selection.anchorNode)) {
        scopeKind = 'q';
        scopeRoot = questionEl;
      }
      if (scopeKind === 'p' && !activePassageHtml) {
        pendingHighlightRef.current = null;
        setSelectionMenu(null);
        return;
      }
    }

    if (!scopeKind || !scopeRoot) {
      pendingHighlightRef.current = null;
      setSelectionMenu(null);
      return;
    }

    const scopeKey = readingHighlightScopeKey(scopeKind, currentPassageKey);
    const anchorOffset = selection.anchorNode
      ? nodeOffsetToCharOffset(scopeRoot, selection.anchorNode, selection.anchorOffset)
      : null;
    const existingEntry = highlightStoreRef.current[scopeKey];
    const clearTarget =
      canPaint && anchorOffset !== null && existingEntry && findSpanIndexAt(existingEntry.spans, anchorOffset) !== -1
        ? { scopeKey, offset: anchorOffset }
        : null;

    const canNote = roomOn && scopeKind === 'p' && Boolean(pendingSpan) && !notesReadOnly;
    const canHighlight = canPaint && Boolean(pendingSpan);

    if (!canHighlight && !canNote && !clearTarget) {
      pendingHighlightRef.current = null;
      setSelectionMenu(null);
      return;
    }

    pendingHighlightRef.current = pendingSpan ? { scopeKey, span: pendingSpan, scopeKind } : null;
    setSelectionMenu({
      x: Math.min(window.innerWidth - 190, Math.max(12, at.x)),
      y: Math.min(window.innerHeight - 54, Math.max(12, at.y)),
      canHighlight,
      canNote,
      clearTarget,
    });
  };

  // Selecting with a finger ends without a mouse event. The room waits until the handles rest, then
  // puts the bar under the words: the phone's own menu sits above them.
  const offerSelectionToolsRef = useRef(offerSelectionTools);
  offerSelectionToolsRef.current = offerSelectionTools;
  useEffect(() => {
    if (!roomOn || phase !== 'inprogress') return undefined;
    let touch = window.matchMedia?.('(pointer: coarse)')?.matches ?? false;
    let timer: number | undefined;
    const onPointer = (event: PointerEvent) => { touch = event.pointerType === 'touch'; };
    const onSelection = () => {
      window.clearTimeout(timer);
      if (!touch) return;
      timer = window.setTimeout(() => {
        const selection = window.getSelection();
        // A tap on the bar may drop the selection first: the bar then still works on the words it was opened for.
        if (!selection || selection.isCollapsed || !selection.rangeCount) return;
        const node = selection.getRangeAt(0).commonAncestorContainer;
        if (!passageScopeRef.current?.contains(node) && !questionScopeRef.current?.contains(node)) return;
        const box = selection.getRangeAt(0).getBoundingClientRect?.();
        offerSelectionToolsRef.current(null, { x: box?.left ?? 12, y: (box?.bottom ?? 0) + 28 });
      }, 250);
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('selectionchange', onSelection);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('selectionchange', onSelection);
    };
  }, [phase, roomOn]);

  // The room's bar is wider than the old one and wraps on a phone: keep all of it inside the window.
  useLayoutEffect(() => {
    const bar = selectionToolsRef.current;
    if (!roomOn || !selectionMenu || !bar) return;
    const box = bar.getBoundingClientRect();
    bar.style.left = `${Math.max(12, Math.min(selectionMenu.x, window.innerWidth - box.width - 12))}px`;
    bar.style.top = `${Math.max(12, Math.min(selectionMenu.y, window.innerHeight - box.height - 12))}px`;
  }, [roomOn, selectionMenu]);

  // The room's bar belongs to the words it was opened for. Pressing anything else (the Questions tab,
  // the question list) or scrolling moves on from them, so it closes rather than float over an answer.
  useEffect(() => {
    if (!roomOn || !selectionMenu) return undefined;
    const openedAt = performance.now();
    const close = () => { pendingHighlightRef.current = null; setSelectionMenu(null); };
    const onPress = (event: Event) => {
      if (!selectionToolsRef.current?.contains(event.target as Node)) close();
    };
    // Enter or Space on a tab is a click without a pointer; a mouse click follows the drag that opened the bar.
    const onClick = (event: MouseEvent) => { if (event.detail === 0) onPress(event); };
    // Selecting near the edge scrolls the text, and that last scroll can arrive just after the bar opens.
    const onScroll = () => { if (performance.now() - openedAt > 150) close(); };
    document.addEventListener('pointerdown', onPress, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPress, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [roomOn, selectionMenu]);

  const startNote = () => {
    const pending = pendingHighlightRef.current;
    window.getSelection()?.removeAllRanges();
    pendingHighlightRef.current = null;
    setSelectionMenu(null);
    if (pending?.scopeKind === 'p') passageNotesRef.current?.begin(pending.span);
  };

  const applyHighlight = () => {
    if (isHighlightAttemptClosed) {
      window.getSelection()?.removeAllRanges();
      pendingHighlightRef.current = null;
      setSelectionMenu(null);
      return;
    }
    const pending = pendingHighlightRef.current;
    if (pending) {
      const scopeRoot = pending.scopeKind === 'p' ? passageScopeRef.current : questionScopeRef.current;
      if (scopeRoot && (pending.scopeKind !== 'p' || activePassageHtml)) {
        const len = scopeTextLength(scopeRoot);
        const existing = highlightStoreRef.current[pending.scopeKey];
        const baseSpans = existing && existing.len === len ? existing.spans : [];
        const nextSpans = addSpan(baseSpans, pending.span);
        const nextStore: HighlightStore = {
          ...highlightStoreRef.current,
          [pending.scopeKey]: { len, spans: nextSpans },
        };
        persistHighlights(nextStore);
      }
    }
    window.getSelection()?.removeAllRanges();
    pendingHighlightRef.current = null;
    setSelectionMenu(null);
  };

  const clearSingleHighlight = () => {
    if (isHighlightAttemptClosed) {
      window.getSelection()?.removeAllRanges();
      pendingHighlightRef.current = null;
      setSelectionMenu(null);
      return;
    }
    const target = selectionMenu?.clearTarget;
    if (target) {
      const existing = highlightStoreRef.current[target.scopeKey];
      if (existing) {
        const nextSpans = removeSpanAt(existing.spans, target.offset);
        const nextStore: HighlightStore = { ...highlightStoreRef.current };
        if (nextSpans.length) {
          nextStore[target.scopeKey] = { len: existing.len, spans: nextSpans };
        } else {
          delete nextStore[target.scopeKey];
        }
        persistHighlights(nextStore);
      }
    }
    window.getSelection()?.removeAllRanges();
    pendingHighlightRef.current = null;
    setSelectionMenu(null);
  };

  const clearHighlights = () => {
    (CSS as any).highlights?.delete?.('reading-highlight');
    highlightRangesRef.current = [];
    pendingHighlightRef.current = null;
    if (!isHighlightAttemptClosed) persistHighlights({});
    setSelectionMenu(null);
  };

  const hasAnyHighlights = highlightVersion >= 0
    && Object.values(highlightStoreRef.current).some((entry) => entry.spans.length > 0);
  const selectionToolbar = selectionMenu ? (
    <div ref={selectionToolsRef} className={roomOn ? `reading-next-selection-tools ${noteStyles.tools}` : 'reading-next-selection-tools'} style={{ left: selectionMenu.x, top: selectionMenu.y }} role="toolbar" aria-label="Selected text tools">
      {selectionMenu.canHighlight ? <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={applyHighlight}>Highlight</button> : null}
      {selectionMenu.canNote && !notesReadOnly ? <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={startNote}>Note</button> : null}
      {selectionMenu.clearTarget ? <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={clearSingleHighlight}>Clear</button> : null}
      {hasAnyHighlights ? <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={clearHighlights}>{roomOn ? 'Clear all highlights' : 'Clear all'}</button> : null}
    </div>
  ) : null;

  useEffect(() => {
    const testing = !roomOn && ['inprogress', 'submitting'].includes(phase);
    document.body.classList.toggle('reading-next-testing', testing);
    document.body.classList.toggle('reading-next-preview', !!params?.adminPreview);
    return () => document.body.classList.remove('reading-next-testing', 'reading-next-preview');
  }, [phase, params?.adminPreview, roomOn]);

  useEffect(() => {
    const active = document.querySelector<HTMLElement>('.exam-palette [aria-current="step"]');
    const strip = active?.parentElement;
    if (!active || !strip) return;
    const button = active.getBoundingClientRect();
    const viewport = strip.getBoundingClientRect();
    if (button.left < viewport.left + 4) strip.scrollLeft -= viewport.left + 4 - button.left;
    else if (button.right > viewport.right - 4) strip.scrollLeft += button.right - viewport.right + 4;
  }, [currentQuestion, currentPart, phase]);

  if (retiredAttempt) return <CorePlayerRetiredNotice backHref={backHref} className="exam-state-shell reading-next-state" />;
  if (phase === 'results') return <ResultView
    result={result}
    title={test?.title || 'IELTS Reading Practice Test'}
    attemptId={attempt?.attempt_id || null}
    anonId={anonCapability() || null}
    from={params?.from || (params?.classItem ? 'my-class' : null)}
    sittingId={params?.sittingId || null}
    testId={test?.test_id || params?.testId || null}
    testType={(test as any)?.test_type || null}
    module={(test as any)?.module || null}
    adminPreview={!!params?.adminPreview}
    share={params?.share || null}
    classItem={params?.classItem || null}
    onRetry={!params?.sittingId && !params?.mockEmbed && !params?.adminPreview && params?.from !== 'mock'
      ? () => { void retryFromResult(); }
      : undefined}
  />;
  if (phase === 'capture' && result) return <MockPostTestCapture
    skill="reading"
    envelope={result}
    onComplete={(payload) => {
      if (payload?.result) { setResult(payload.result); setPhase('results'); }
      else setPhase('sealed');
    }}
  />;

  if (roomOn) {
    // EXAMREAD-0067 FR-001: one branch after every hook; the legacy markup below is untouched.
    if (phase === 'loading' || !params) return <ReadingRoomState kind="loading" backHref={backHref} />;
    if (phase === 'error' && cambridgeBlocked) {
      return <main className="exam-state-shell reading-next-state"><CambridgeCohortNotice skill="reading" backHref={backHref} /></main>;
    }
    if (phase === 'error') return <ReadingRoomState kind="error" message={error} backHref={backHref} links={errorLinks} onRetry={() => void bootWithRecovery()} />;
    if (passwordNeeded) return <ReadingRoomPassword wrong={passwordWrong} backHref={backHref} onUnlock={(value) => {
      passwordTriedRef.current = true;
      try { sessionStorage.setItem(`reading-pw:${params.testId}`, value); } catch { /* the header is then simply absent */ }
      void bootWithRecovery();
    }} />;
    if (phase === 'prestart' && admissionRequired) return (
      <ExamEntryGate
        enabled={isFullReadingEntry && !mockSectionPermitted}
        measuring={mockSectionChecking}
        preferOuterViewport={Boolean(params?.mockEmbed)}
        alreadyRunning
        surface="/reading/exam/session"
        backHref={backHref}
        backLabel="Back to Reading"
        practiceHref="/practice"
        blockFrame={ReadingRoomScreen}
        loadingFallback={<ReadingRoomState kind="loading" backHref={backHref} />}
      >
        <ReadingRoomPrestart
          title="Reading test"
          meta="The timer starts when you begin the test."
          backHref={backHref}
          resumeAvailable={false}
          overdue={false}
          onResume={resume}
          onStart={() => void startFreshIfAllowed()}
        />
      </ExamEntryGate>
    );
    if (phase === 'prestart' && test) {
      const prestartCard = (
        <ReadingRoomPrestart
          title={test.title}
          meta={`${test.passages.length} passages · ${total} questions · ${test.time_limit_minutes} minutes`}
          backHref={backHref}
          resumeAvailable={resumeAvailable}
          overdue={resumeAvailable && attempt?.submit_deadline_passed === true}
          allowNewAttempt={!(isFullReadingEntry && !allowNarrowSectionEntry)}
          startQuestion={plan?.kind === 'ask' ? plan : null}
          startWarning={startWarning}
          askAgain={askAgain}
          onResume={resume}
          onStart={async () => {
            const outcome = await startFreshIfAllowed({ keepScreen: resumeAvailable && attempt?.submit_deadline_passed !== true, previousId: attempt?.attempt_id });
            unverifiedAttemptRef.current = outcome === 'unreachable';
            return outcome;
          }}
        />
      );
      if (isFullReadingEntry && !canResumeOnPhone && !mockSectionPermitted) {
        return (
          <ExamEntryGate
            enabled
            measuring={mockSectionChecking}
            preferOuterViewport={Boolean(params?.mockEmbed)}
            surface="/reading/exam/session"
            backHref={backHref}
            backLabel="Back to Reading"
            practiceHref="/practice"
            blockFrame={ReadingRoomScreen}
            loadingFallback={<ReadingRoomState kind="loading" backHref={backHref} />}
          >
            {prestartCard}
          </ExamEntryGate>
        );
      }
      return prestartCard;
    }
    if (phase === 'sealed') return <ReadingRoomState kind="sealed" backHref={backHref} />;
    if (!['inprogress', 'submitting'].includes(phase) || !test) return null;

    const sections: ExamRoomSection[] = passages.map((passage) => {
      const part = Number(passage.passage_order || 1);
      const own = test.questions.filter((question) => Number(question.passage_order || 1) === part);
      return { id: `p${part}`, kind: 'passage' as const, index: part, firstQ: own[0]?.q_num ?? 0, lastQ: own.at(-1)?.q_num ?? 0 };
    }).filter((section) => section.firstQ > 0);
    const roomQuestions: ExamRoomQuestion[] = test.questions.map((question) => ({
      q: question.q_num,
      sectionId: `p${Number(question.passage_order || 1)}`,
      answered: answers.has(question.q_num),
      flagged: flagged.has(question.q_num),
      saveState: saveStates.get(question.q_num),
    }));
    const failed = unsavedFailed;
    const saveStatus: ExamRoomSaveStatus = failed
      ? { state: 'failed', lastSavedAt: lastSavedAt ?? undefined, unsaved: failed, onRetry: () => coordinatorRef.current?.retryFailed?.() }
      : unsavedRetrying ? { state: 'retrying', lastSavedAt: lastSavedAt ?? undefined, unsaved: unsavedRetrying }
        : unsavedPending ? { state: 'saving', lastSavedAt: lastSavedAt ?? undefined }
          : lastSavedAt ? { state: 'saved', lastSavedAt } : { state: 'idle' };
    const preview = !!params.adminPreview;
    const isFullTest = roomFullTest && !params.classItem;
    const over = closedElsewhere && closedElsewhere.attemptId === attempt?.attempt_id && isAttemptClosed && submitOutcome === 'idle'
      ? {
        submitted: closedElsewhere.how !== 'unknown',
        resultsHref: closedElsewhere.how === 'reviewable' && !params.mockEmbed
          ? readingReviewHref(closedElsewhere.attemptId, {
            anonId: params.share ? anonCapability() || null : null, from: params.from, sittingId: params.sittingId, classItem: params.classItem,
          })
          : null,
      }
      : null;
    return (
      <ReadingWriteContext.Provider value={writeAllowed && !timeChecking}><ExamImageProvider {...imageRoom}>
        <ReadingExamRoom
          title={test.title}
          subtitle={`Passage ${currentPart} of ${passages.length || 1}`}
          isFullTest={isFullTest}
          embedded={!!params.mockEmbed}
          preview={preview}
          attemptKey={attempt?.attempt_id || `preview:${test.test_id}`}
          ownerKey={params.share ? 'share-capability' : user?.id || 'anon'}
          exitHref={backHref}
          over={over}
          timer={preview || params.mockEmbed || uncalibratedSlowBoot || over ? null : { kind: 'countdown', remainingSeconds: remaining, onExpire: () => {} }}
          saveStatus={over ? { state: 'idle' } : saveStatus}
          sections={sections}
          questions={roomQuestions}
          currentQ={currentQuestion}
          onJump={jumpToQuestion}
          onToggleFlag={toggleFlag}
          flagsReady={flagReady}
          passage={<ReadingPassageNotes
            key={`${attempt?.attempt_id ?? 'preview'}:${currentPassageKey}`}
            ref={passageNotesRef}
            scopeRef={passageScopeRef}
            ready={Boolean(activePassageHtml)}
            palette={roomFullTest ? 'default' : displayTheme}
            notes={noteScopes[readingHighlightScopeKey('p', currentPassageKey)] ?? NO_NOTES}
            readOnly={notesReadOnly}
            onChange={(edit) => changeNotes(readingHighlightScopeKey('p', currentPassageKey), edit)}
          ><div ref={setPassageScopeEl} className="reading-room-palette" data-room-palette={roomFullTest ? 'default' : displayTheme} onMouseUp={offerHighlight}><PassageView key={currentPassageKey} passage={currentPassage} html={activePassageHtml} /></div></ReadingPassageNotes>}
          questionPane={<div ref={setQuestionScopeEl} id="exam-questions" className="reading-room-palette" data-room-palette={roomFullTest ? 'default' : displayTheme} onMouseUp={offerHighlight}>
            <div className="exam-questions__part-heading"><strong>Passage {currentPart}</strong>{questions.length ? ` — Questions ${questions[0].q_num}–${questions.at(-1)?.q_num}` : ''}</div>
            <div className="reading-next-question-group">{questionRuns.map((run) => <QuestionRun
              key={`${run[0].question_type || 'question'}-${run[0].q_num}`}
              run={run}
              part={currentPart}
              answers={answers}
              saveStates={saveStates}
              flagged={flagged} flagReady={flagReady}
              currentQuestion={currentQuestion}
              onAnswer={updateAnswer}
              onFlag={toggleFlag}
              onCurrent={setCurrentQuestion}
            />)}</div>
          </div>}
          submit={{
            label: 'Submit',
            onSubmit: () => submitRoom(false),
            outcome: submitOutcome,
            savedUpTo: clockTime(lastSavedAt) ?? undefined,
            onRetry: retryAtTimeUp,
            disabledReason: !writeAllowed
              ? (isAttemptClosed
                ? 'This test attempt is no longer open.'
                : clockRefreshState === 'failed'
                  ? 'Could not connect. Check your connection and try again.'
                  : 'Checking your test session…')
              : undefined,
          }}
          flush={flushRoom}
          losesWork={() => (coordinatorRef.current?.snapshot?.().size ?? 0) > 0}
          session={sessionState}
          secureCopy={secureCopy}
          reloadFromServer={reloadFromServer}
          onWriteRightChange={onWriteRightChange}
          ask={ask}
          onAskChoice={chooseAsk}
          clockRefreshFailed={clockRefreshState === 'failed'}
          onRetryClockRefresh={() => runSlowBootCalibration()}
          options={{ open: settingsOpen, onOpen: setSettingsOpen, size: displaySize, onSize: setDisplaySize, theme: displayTheme, onTheme: isFullTest ? undefined : setDisplayTheme }}
          notes={<>
            {preview ? <p role="status"><strong>Admin preview</strong> — preview only. Answers stay in this tab and no test attempt or result is saved.{' '}
              <a href={`/reading/review?admin_test_id=${encodeURIComponent(test.test_id)}`}>Review answers</a>{' '}
              <a href={backHref}>Back to tests</a></p> : null}
            {!preview ? <AttemptReviewFlagStatus ready={flagApi.ready} states={flagApi.states} error={flagApi.error} onRetry={flagApi.retry} lang="en" /> : null}
          </>}
        />
        {selectionToolbar}
      </ExamImageProvider></ReadingWriteContext.Provider>
    );
  }

  return (
    <>
      <a className="vh" href="#exam-questions">Skip to test content</a>
      <header className="exam-topbar" role="banner">
        <div className="exam-topbar__left">
          <div className="exam-topbar__candidate">Aver Learning <b>{params?.adminPreview ? 'Admin preview' : user?.email || (params?.share ? 'Guest candidate' : 'Candidate')}</b></div>
          <div className="exam-topbar__section">IELTS Reading · {test?.title || 'Reading Test'}</div>
        </div>
        <div className="exam-timer-wrap" hidden={!['inprogress', 'submitting'].includes(phase) || !!params?.mockEmbed || !!params?.adminPreview}>
          <div className="exam-timer" data-state={remaining <= 300 ? 'critical' : remaining <= 600 ? 'warning' : 'normal'} role="timer" aria-live="off">{formatTime(remaining)}</div>
          <div className="exam-timer__label">time remaining</div>
        </div>
        <div className="exam-topbar__right">
          <button className="exam-tool" type="button" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((open) => !open)}>Options</button>
          <button className="exam-tool" type="button" onClick={() => setHelpOpen(true)}>Help</button>
        </div>
      </header>
      {settingsOpen ? <aside className="exam-settings" aria-label="Reading display options">
        <p className="exam-settings__title">Text size</p>
        <label className="reading-next-setting-field"><span>Size</span><select value={displaySize} onChange={(event) => setDisplaySize(event.target.value)}>
          <option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option>
        </select></label>
        <p className="exam-settings__title">Colour theme</p>
        <label className="reading-next-setting-field"><span>Theme</span><select value={displayTheme} onChange={(event) => setDisplayTheme(event.target.value)}>
          <option value="default">Default</option><option value="cream">Black on cream</option><option value="dark">White on black</option><option value="yellow-on-blue">Yellow on blue</option>
        </select></label>
      </aside> : null}

      {phase === 'loading' ? <main className="exam-state-shell reading-next-state"><p className="exam-state-msg">Đang tải bài thi…</p></main> : null}
      {phase === 'error' ? (cambridgeBlocked ? (
        <main className="exam-state-shell reading-next-state"><CambridgeCohortNotice skill="reading" backHref={backHref} /></main>
      ) : (
        <main className="exam-state-shell reading-next-state">
          <p className="exam-state-msg exam-state-msg--error" role="alert">{error}</p>
          <div className="reading-next-error-actions">
            {errorLinks ? errorLinks.map((link, index) => (
              <a key={link.href} className={`exam-btn${index ? '' : ' exam-btn--primary'}`} href={link.href}>{link.label}</a>
            )) : <>
            {expiredError ? (
              !(isFullReadingEntry && !allowNarrowSectionEntry) ? (
                <button className="exam-btn exam-btn--primary" type="button" onClick={() => void startFreshIfAllowed()}>Làm lượt mới</button>
              ) : null
            ) : (
              <button className="exam-btn exam-btn--primary" type="button" onClick={() => void bootWithRecovery()}>Thử lại</button>
            )}
            <a className="exam-btn" href={backHref}>← Về danh sách đề</a>
            </>}
          </div>
        </main>
      )) : null}
      {phase === 'prestart' && admissionRequired ? (
        <ExamEntryGate
          enabled={isFullReadingEntry && !mockSectionPermitted}
          measuring={mockSectionChecking}
          preferOuterViewport={Boolean(params?.mockEmbed)}
          alreadyRunning
          surface="/reading/exam/session"
          backHref={backHref}
          backLabel="Back to Reading"
          practiceHref="/practice"
          loadingFallback={<main className="exam-state-shell reading-next-state"><p className="exam-state-msg">Đang tải bài thi…</p></main>}
        >
          <main className="exam-state-shell reading-next-state"><div className="exam-card">
            <h1 className="exam-card__title">Reading test</h1><p>The timer starts when you begin the test.</p>
            <button className="exam-btn exam-btn--primary" type="button" onClick={() => void startFreshIfAllowed()}>Start test</button>
            <a className="exam-btn" href={backHref}>← Back</a>
          </div></main>
        </ExamEntryGate>
      ) : null}
      {phase === 'prestart' && test ? (
        <ExamEntryGate
          enabled={isFullReadingEntry && !canResumeOnPhone && !mockSectionPermitted}
          measuring={mockSectionChecking}
          preferOuterViewport={Boolean(params?.mockEmbed)}
          surface="/reading/exam/session"
          backHref={backHref}
          backLabel="Back to Reading"
          practiceHref="/practice"
          loadingFallback={<main className="exam-state-shell reading-next-state"><p className="exam-state-msg">Đang tải bài thi…</p></main>}
        >
          <main className="exam-state-shell reading-next-state">
            <div className="exam-card">
              <h1 className="exam-card__title">{test.title}</h1>
              <div className="exam-card__meta">{test.passages.length} passages · {total} questions · {test.time_limit_minutes} minutes</div>
              <div className="exam-rules"><h3>Before you start</h3><ul><li>The timer runs continuously once you start.</li><li>Your answers are saved automatically.</li><li>Reloading the page resumes your current attempt.</li><li>Your answers are submitted automatically when time runs out.</li></ul></div>
              {resumeAvailable && attempt?.submit_deadline_passed === true ? (
                <p className="exam-card__note" role="status">Your previous attempt ran out of time while you were away. It could not be submitted and has no score.</p>
              ) : null}
              <div className="reading-next-prestart-actions">
                <a className="exam-btn" href={backHref}>← Back</a>
                {resumeAvailable && attempt?.submit_deadline_passed !== true ? (
                  <button className="exam-btn exam-btn--primary" type="button" onClick={resume}>Resume test</button>
                ) : null}
                {!(isFullReadingEntry && !allowNarrowSectionEntry) ? (
                  <button
                    className={resumeAvailable && attempt?.submit_deadline_passed === true ? 'exam-btn exam-btn--primary' : 'exam-btn'}
                    type="button"
                    onClick={() => askThenStart()}
                  >{resumeAvailable ? 'Start a new attempt' : 'Start test'}</button>
                ) : null}
              </div>
            </div>
          </main>
        </ExamEntryGate>
      ) : null}
      {['inprogress', 'submitting'].includes(phase) && test ? <>
        {isFullReadingEntry && !params?.mockEmbed && phoneGate.narrowDuringAttempt ? <FullTestNarrowNotice open minWidth={phoneGate.minViewportPx} /> : null}
        {params?.adminPreview ? <aside className="exam-admin-preview" role="status"><strong>Admin preview</strong><span>Preview only. Answers stay in this tab and no test attempt or result is saved.</span><span className="exam-admin-preview__actions"><a className="exam-btn" href={`/reading/review?admin_test_id=${encodeURIComponent(test.test_id)}`}>Review answers</a><a className="exam-btn" href={backHref}>Back to tests</a></span></aside> : null}
        <section className="reading-next-part-strip" aria-label={`Part ${currentPart}`}>
          <strong>Part {currentPart}</strong>
          <span>{questions.length ? `Read the text and answer questions ${questions[0].q_num}–${questions.at(-1)?.q_num}.` : 'Read the text and answer the questions.'}</span>
        </section>
        <main className="exam-split reading-next-state" id="reading-next-player" style={{ '--exam-split-left': `${splitPercent}%` } as CSSProperties} onMouseUp={offerHighlight}>
          <section ref={setPassageScopeEl} className="exam-passage" aria-label="Reading passage"><PassageView key={currentPassageKey} passage={currentPassage} html={activePassageHtml} /></section>
          <div
            className="exam-divider"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize passage and question panels"
            aria-valuemin={30}
            aria-valuemax={70}
            aria-valuenow={Math.round(splitPercent)}
            onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
            onPointerMove={(event) => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
              if (!bounds?.width) return;
              setSplitPercent(Math.min(70, Math.max(30, (event.clientX - bounds.left) / bounds.width * 100)));
            }}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              if (event.key === 'Home') setSplitPercent(30);
              else if (event.key === 'End') setSplitPercent(70);
              else setSplitPercent((value) => Math.min(70, Math.max(30, value + (event.key === 'ArrowLeft' ? -2 : 2))));
            }}
          />
          <section ref={setQuestionScopeEl} className="exam-questions" id="exam-questions" aria-label="Questions">
            <div className="exam-questions__part-heading"><strong>Part {currentPart}</strong>{questions.length ? ` — Questions ${questions[0].q_num}–${questions.at(-1)?.q_num}` : ''}</div>
            <ReadingWriteContext.Provider value={!timeChecking}><ExamImageProvider {...imageRoom}><div className="reading-next-question-group">{questionRuns.map((run) => <QuestionRun
              key={`${run[0].question_type || 'question'}-${run[0].q_num}`}
              run={run}
              part={currentPart}
              answers={answers}
              saveStates={saveStates}
              flagged={flagged} flagReady={flagReady}
              currentQuestion={currentQuestion}
              onAnswer={updateAnswer}
              onFlag={toggleFlag}
              onCurrent={setCurrentQuestion}
            />)}</div></ExamImageProvider></ReadingWriteContext.Provider>
          </section>
        </main>
        {selectionToolbar}
        <footer className="exam-palette" role="navigation" aria-label="Question palette">
          <div className="exam-palette__grid" role="group" aria-label={`Questions 1 to ${total}`}>
            {passages.map((passage) => {
              const part = Number(passage.passage_order || 1);
              const partQuestions = (test.questions || []).filter((question) => Number(question.passage_order || 1) === part);
              return <div className={`exam-palette__group${part === currentPart ? ' is-active' : ''}`} key={part}>
                <button className="exam-palette__group-label" type="button" aria-expanded={part === currentPart} aria-controls={`reading-part-${part}-numbers`} onClick={() => { if (partQuestions[0]) jumpToQuestion(partQuestions[0].q_num); }}>
                  <strong>Part {part}</strong><span>{partQuestions.filter((question) => answers.has(question.q_num)).length} / {partQuestions.length}</span>
                </button>
                <div className="exam-palette__group-btns" id={`reading-part-${part}-numbers`} hidden={part !== currentPart}>{partQuestions.map((question) => <button
                  className={`exam-palette__q${answers.has(question.q_num) ? ' is-answered' : ''}${flagged.has(question.q_num) ? ' is-flagged' : ''}${saveStates.has(question.q_num) ? ' is-unsaved' : ''}${saveStates.get(question.q_num) === 'failed' ? ' is-save-failed' : ''}${currentQuestion === question.q_num ? ' is-current' : ''}`}
                  aria-label={`Question ${question.q_num}${answers.has(question.q_num) ? ', answered' : ', not answered'}${flagged.has(question.q_num) ? ', marked for review' : ''}${currentQuestion === question.q_num ? ', current' : ''}`}
                  data-q={question.q_num}
                  aria-current={currentQuestion === question.q_num ? 'step' : undefined}
                  key={question.q_num}
                  type="button"
                  onClick={(event) => jumpToQuestion(question.q_num, questionFocusMode(event))}
                >{question.q_num}</button>)}</div>
              </div>;
            })}
          </div>
          {submitNotice ? (
            <div className="reading-next-save-banner" role="alert">
              <span>{submitNotice}</span>
              <button
                className="exam-btn exam-btn--primary"
                type="button"
                disabled={phase === 'submitting'}
                onClick={() => void submit()}
              >
                Nộp lại
              </button>
            </div>
          ) : null}
          <div className="exam-palette__actions">
            <label className="reading-next-review-toggle"><input type="checkbox" checked={flagged.has(currentQuestion)} disabled={phase !== 'inprogress' || (!params?.adminPreview && !flagApi.ready)} onChange={() => toggleFlag(currentQuestion)} /> Review</label>
            {/* The slot keeps its height with or without the message, so a save never resizes the question pane. */}
            <div className="reading-next-save-slot">
              {saveStates.size ? <p className={marksFailed && !unsavedFailed && !unsavedRetrying ? 'vh' : 'reading-next-save-banner'} role="status">
                <span>
                  {unsavedPending ? `Saving ${unsavedPending} answers. ` : ''}
                  {unsavedRetrying ? `Retrying ${unsavedRetrying} answers. ` : ''}
                  {unsavedFailed ? `${unsavedFailed} answers have not been saved to the server.` : 'Keep this tab open until saving finishes.'}
                </span>
                {unsavedFailed ? <button type="button" onClick={() => coordinatorRef.current?.retryFailed?.()}>Retry</button> : null}
              </p> : null}
              {!params?.adminPreview ? <AttemptReviewFlagStatus ready={flagApi.ready} states={flagApi.states} error={flagApi.error} onRetry={flagApi.retry} slot={unsavedFailed || unsavedRetrying ? 'behind' : 'free'} /> : null}
            </div>
            <div className="exam-palette__nav" role="group" aria-label="Previous or next question">
              <button className="exam-palette__nav-btn" type="button" disabled={currentQuestion === test.questions[0]?.q_num} onClick={(event) => moveQuestion(-1, questionFocusMode(event))}>← Previous</button>
              <button className="exam-palette__nav-btn" type="button" disabled={currentQuestion === test.questions.at(-1)?.q_num} onClick={(event) => moveQuestion(1, questionFocusMode(event))}>Next →</button>
            </div>
            {params?.adminPreview ? <a className="exam-btn exam-btn--primary" href={`/reading/review?admin_test_id=${encodeURIComponent(test.test_id)}`}>Review answers</a> : !params?.mockEmbed ? <button className="exam-btn exam-btn--primary" type="button" disabled={phase === 'submitting'} onClick={() => setSubmitOpen(true)}>{phase === 'submitting' ? 'Submitting…' : 'Submit'}</button> : null}
          </div>
        </footer>
      </> : null}
      {phase === 'sealed' ? <main className="exam-state-shell reading-next-state"><p className="exam-state-msg">Reading answers collected. Waiting for the next section…</p></main> : null}

      {submitOpen && !params?.adminPreview ? <div className="exam-modal" role="dialog" aria-modal="true" aria-labelledby="reading-next-submit-title">
        <div className="exam-modal__backdrop" onClick={() => { if (phase !== 'submitting') setSubmitOpen(false); }} />
        <div ref={submitDialogRef} className="exam-modal__panel reading-next-submit-panel" tabIndex={-1}>
          <h2 id="reading-next-submit-title">Submit answers?</h2>
          <p>{answers.size < total ? `You have ${total - answers.size} unanswered questions out of ${total}.` : `You have answered all ${total} questions.`}</p>
          <div className="exam-modal__actions"><button ref={submitCancelRef} className="exam-btn" type="button" disabled={phase === 'submitting'} onClick={() => setSubmitOpen(false)}>Return to test</button><button className="exam-btn exam-btn--primary" type="button" disabled={phase === 'submitting'} onClick={() => void submit()}>Submit answers</button></div>
        </div>
      </div> : null}
      {helpOpen ? <div className="exam-modal" role="dialog" aria-modal="true" aria-labelledby="reading-next-help-title">
        <div className="exam-modal__backdrop" onClick={() => setHelpOpen(false)} />
        <div ref={helpDialogRef} className="exam-modal__panel reading-next-submit-panel" tabIndex={-1}>
          <h2 id="reading-next-help-title">Reading test help</h2>
          <ul className="reading-next-help-list"><li>Use the divider to balance the passage and question panes.</li><li>Select text in the passage or questions to highlight it for this attempt.</li><li>Choose a question number to move between parts.</li><li>Mark Review to turn that question into a circle in the bottom bar.</li><li>Options changes text size and colour theme without affecting your answers.</li></ul>
          <div className="exam-modal__actions"><button ref={helpCloseRef} className="exam-btn exam-btn--primary" type="button" onClick={() => setHelpOpen(false)}>Close help</button></div>
        </div>
      </div> : null}
    </>
  );
}
