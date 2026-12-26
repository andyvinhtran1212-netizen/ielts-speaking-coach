'use client';

import { roomAudioError } from '@/lib/listening-room-audio-error';
import { useListeningDrillPlayback } from '@/lib/listening-drill-playback';
import { Fragment, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { ClassLateNote } from '@/components/learner/class-late-note';
import { useAuth } from '@/lib/auth/auth-provider';
import { boundedExamFlush, boundedExamSave, EXAM_PRE_SUBMIT_DEADLINE_MS, EXAM_READ_DEADLINE_MS, EXAM_SUBMIT_DEADLINE_MS } from '@/lib/exam-save-deadline.mjs';
import { SLOW_RETRY_MS } from '@/lib/exam-slow-retry.mjs';
import { normalizeTextSize, TEXT_SIZE_STORAGE_KEY, type ListeningTextSize } from '@/lib/listening-text-size.mjs';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import { coreOperationRequest } from '@/lib/core-operation-intent.mjs';
import { startErrorMessage } from '@/lib/class-start-error.mjs';
import { corePlayerRouteRetired } from '@/lib/core-player-affinity.mjs';
import { CorePlayerRetiredNotice, reportRetiredCorePlayerAttempt } from '@/components/core-player-retired-notice';
import { noteTemplateTree } from '@/lib/note-template-tree.mjs';
import { examResultNextStepSummaryVi, examResultOutcomes } from '@/lib/exam-result-outcomes.mjs';
import { listeningResultParts } from '@/lib/listening-result-parts.mjs';
import { fetchNextListeningTest, type NextListeningTestLink } from '@/lib/next-library-item.mjs';
import {
  createListeningSaveCoordinator,
  isListeningNothingSavedOverdue,
  isPracticeListeningTest,
  listeningResumeNote,
  listeningAudioPolicy,
  listeningSubmitOutcome,
  listeningTemplateCoversQuestions,
  listeningTemplateRenderedQNums,
  LISTENING_ABANDONED_MESSAGE,
  LISTENING_NOTHING_SAVED_CHECK_MS,
  listeningAnswersFromRows,
  listeningStoredValuesFromRows,
  listeningDictationHref,
  listeningInlineTokens,
  listeningInstructionParts,
  listeningKeepChangeAnswer,
  listeningLibraryHref,
  listeningQuestions,
  listeningRendererHref,
  listeningResumeOffsetSeconds,
  mockAudioStartSeconds,
  listeningReviewHref,
  listeningTableCellLines,
  listeningTestParams,
  normalizeListeningResume,
  normalizeListeningTest,
  validListeningQNum,
} from '@/lib/listening-test-controller.mjs';
import { learnerPaperTitle } from '@/lib/learner-paper-title.mjs';
import { agreedToClose, answeredRows, otherOpenAttempt, refusedStart, startOverWarning, startPlan, type OtherOpenAttempt } from '@/lib/other-open-attempt.mjs';
import { reconcileReadingReload } from '@/lib/reading-exam-controller.mjs';
import { clockOffsetMs } from '@/lib/server-clock.mjs';
import {
  addDivergence, classifyLeaseError, conflictIsHarmless, guardedSaveBody, leaseBody, planInitialLeaseRetry, planLeaseReplay, sameValue,
  removeDivergence, renewIntervalMs, resolveDivergence,
} from '@/lib/listening-write-lease.mjs';
import { applyListeningSpeed, readListeningSpeed, rememberListeningSpeed } from '@/lib/listening-speed-preference.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { MockPostTestCapture } from '@/components/mock-post-test-capture';
import { useAttemptReviewFlags } from '@/lib/use-attempt-review-flags';
import { AttemptReviewFlagStatus, reviewFlagsFailed } from '@/components/attempt-review-flag-status';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { useMockEmbedAnswers } from '@/lib/use-mock-embed-answers';
import { collectFlush } from '@/lib/exam-room/collect-flush.mjs';
import { useExamRoomFlag } from '@/lib/exam-room/use-exam-room-flag';
import { useUnsavedAnswersLeaveGuard } from '@/lib/use-unsaved-answers-leave-guard';
import { CambridgeCohortNotice, isCambridgeCohortDeniedError } from '@/components/cambridge-cohort-notice';
import {
  clearForeignLocalCopies, clearLocalCopy, localCopyExpiry, planLocalCopyReplay, readLocalCopy,
  removeAckedFromCopy, writeLocalCopy,
} from '@/lib/exam-room/local-copy.mjs';
import { ExamEntryGate } from '@/components/exam-room/exam-entry-gate';
import { Button } from '@/components/ui/button';
import { ExamImage, ExamImageProvider } from '@/components/exam-room/exam-image';
import { bufferedPercent, bufferWaitCounted, bufferWaitEnded, bufferWaitStarted, createListeningBufferStats, loadListeningBufferStats, sendListeningBufferEvent } from '@/lib/listening-buffer-telemetry';
import { FullTestNarrowNotice } from '@/components/exam-room/full-test-narrow-notice';
import type { ExamRoomSession } from '@/components/exam-room/types';
import { useFullTestGate, useLiveMockSectionAuthorization } from '@/lib/use-full-test-gate';
import { lazyLegacyRoom } from '@/components/exam-room/lazy-legacy-room';
import type { ListeningRoomSubmit, ListeningTestRoomProps } from './listening-test-room';
import { boundedRequest, discardGuardedAttempt } from './listening-discard-attempt';
import { EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT } from '@/lib/exam-text-input';
import { focusQuestionControl, questionFocusMode, questionFrame } from '@/lib/focus-question-control.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import {
  ListeningTabNotice,
  flushListeningCoordinatorForHandover,
  hasListeningTabNotice,
  useListeningTabGuard,
} from './listening-tab-guard';

// EXAMROOM-0070: loaded on first use, like the Reading room, so the page with the flag off never
// downloads the frame or the fonts. LegacyRoomRoot brings av2-root, the font classes and base.css.
// The room already draws the loading phase, so its code arrives before an attempt can start.
const LazyListeningTestRoom = lazyLegacyRoom<ListeningTestRoomProps>(
  () => import('./listening-test-room').then((m) => m.ListeningTestRoom));
const LazyListeningRoomScreen = lazyLegacyRoom<{ children: ReactNode }>(
  () => import('./listening-test-room').then((m) => m.ListeningRoomScreen));
/** The room's page around the phone block. */
function ListeningRoomScreen({ children }: { children: ReactNode }) {
  return <Suspense fallback={<main className="listening-next-shell" data-exam-room-pending><div className="empty-state">Đang tải bài Listening…</div></main>}><LazyListeningRoomScreen>{children}</LazyListeningRoomScreen></Suspense>;
}
function ListeningTestRoom(props: ListeningTestRoomProps) {
  return <Suspense fallback={<main className="listening-next-shell" data-exam-room-pending><div className="empty-state">Đang tải bài Listening…</div></main>}><LazyListeningTestRoom {...props} /></Suspense>;
}

type ListeningPhase = 'loading' | 'error' | 'prestart' | 'inprogress' | 'submitting' | 'capture' | 'results' | 'sealed';
/** The last Part whose `section_start` cue the recording has passed at `seconds`; 0 before any cue. */
function partAtTime(cuePoints: any[] | undefined, seconds: number) {
  let part = 0;
  for (const cue of cuePoints || []) {
    if (cue?.type === 'section_start' && Number(cue.timestamp_seconds) <= seconds + 0.5) part = Math.max(part, Number(cue.section_num) || 0);
  }
  return part;
}

type AnswerMap = Map<number, string>;
/** The A–B points of the practice player, in seconds. */
type PracticeLoop = { a?: number; b?: number };
type SaveMap = Map<number, 'pending' | 'retrying' | 'failed'>;
type Attempt = { attempt_id: string; started_at: string; server_now?: string; answers?: any[]; renderer_affinity?: 'legacy' | 'next' | null; attempt_purpose?: string | null; mock_sitting_id?: string | null; write_guarded?: boolean; source?: string };
type Divergence = { q: number; stored: string | null; pending: string };
type LeaseState = 'idle' | 'pending' | 'ready' | 'failed';
type ClosedElsewhereState = { message: string; resultsHref: string | null };
type ListeningTest = any;

const LISTENING_SUBMITTED_ELSEWHERE_MESSAGE = 'This test was submitted in another tab or device.';
const LISTENING_CLOSED_ELSEWHERE_MESSAGE = 'This test was closed in another tab or device.';

/** No HTTP status, or one that does not say whether the server took the submit. */
function submitOutcomeUnknown(caught: any): boolean {
  const status = Number(caught?.status);
  return !status || [408, 425, 429].includes(status) || status >= 500;
}

function withQuery(path: string, pairs: Array<[string, string | null]>) {
  const query = new URLSearchParams();
  for (const [key, value] of pairs) if (value) query.set(key, value);
  const suffix = query.toString();
  return suffix ? `${path}?${suffix}` : path;
}

// EXAMLISTENT-0070 FR-014: the on-device copy before "Sign in again".
function roomStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}
/** Item 1040: how long the audio may wait for data before "Reload audio" appears. A chosen number, not a measured one. */
const AUDIO_STALL_MS = 15_000;
/** How long stalled audio gets to play on by itself once the connection is back. */
const STALL_ONLINE_WAIT_MS = 3_000;
const ROOM_RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Thrown by `acquireLease` when its attempt is no longer the current one. */
class LeaseStale extends Error { constructor() { super('lease-request-stale'); } }

const LEASE_UNSETTLED_MESSAGE = 'Still confirming your saved answers. Keep this page open; try again in a moment.';
/** A request for the lease, or the read-back after it, that never answers counts as a lost connection. */
const LEASE_ANSWER_TIMEOUT_MS = 15_000;
async function answerInTime<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => {
    const error = new TypeError('write-lease-timeout'); reject(error); abort.abort(error);
  }, LEASE_ANSWER_TIMEOUT_MS); });
  try { return await Promise.race([send(abort.signal), late]); } finally { clearTimeout(timer); }
}
const LEASE_CLOSED_MESSAGE = 'This test is no longer open for answers. Go back and open it again from your list.';
const LEASE_OTHER_TAB_MESSAGE = 'Another tab is editing this test. Close it, then select Retry.';
const LEASE_ACCOUNT_MESSAGE = 'We cannot reach this test with your account. Sign in again, then select Retry.';

const ROOM_ABANDON_MESSAGES: Record<string, string> = {
  not_self_selected: 'This attempt belongs to an assignment or a test session and cannot be abandoned.',
  resume_expired: 'This attempt has expired and can no longer be changed.',
  attempt_changed: 'This attempt changed in another tab. Reload the page, then try again.',
};

// "Start a new attempt" over a write-guarded attempt: what is known about the old one when it stops.
const NEW_ATTEMPT_NOTICES = {
  unchanged: 'The current attempt was not changed. Try again.',
  lost: 'Another tab is editing this test. The current attempt was not changed. Try again.',
  'not-own': ROOM_ABANDON_MESSAGES.not_self_selected,
  unknown: 'We could not confirm whether your previous attempt was discarded. Try again.',
  discarded: 'Your previous attempt was discarded. The new attempt could not start. Try again.',
  expired: 'Your previous attempt has expired. The new attempt could not start. Try again.',
} as const;

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function questionsForSection(section: any) {
  return (section?.exercises || []).flatMap((exercise: any) => {
    const payload = exercise?.payload || {};
    return Array.isArray(payload.questions) ? payload.questions : (Array.isArray(payload.items) ? payload.items : []);
  });
}

function questionRange(section: any) {
  const nums = questionsForSection(section).map((question: any) => Number(question.q_num)).filter(Number.isFinite);
  if (!nums.length) return 'Questions';
  const low = Math.min(...nums);
  const high = Math.max(...nums);
  return low === high ? `Question ${low}` : `Questions ${low}–${high}`;
}

function optionValue(option: any) {
  if (typeof option === 'string') return option;
  return String(option?.letter ?? option?.label ?? option?.value ?? '');
}

function optionText(option: any) {
  if (typeof option === 'string') return option;
  return String(option?.text ?? option?.label ?? option?.letter ?? '');
}

function InlineText({ text, gap }: { text: any; gap?: ReactNode }) {
  return <>{listeningInlineTokens(text, { insertGap: gap !== undefined }).map((token: any, index: number) => {
    let content = token.type === 'gap' ? gap : token.text;
    if (token.emphasis === 'strong' || token.emphasis === 'strong-em') content = <strong>{content}</strong>;
    if (token.emphasis === 'em' || token.emphasis === 'strong-em') content = <em>{content}</em>;
    return <Fragment key={index}>{content}</Fragment>;
  })}</>;
}

function GapInput({ qNum, value, onAnswer, ariaLabel, disabled = false }: {
  qNum: number; value: string; onAnswer(qNum: number, value: string): void; ariaLabel?: string; disabled?: boolean;
}) {
  return <input
    className="ft-q-input ielts-gap-input"
    data-q-num={qNum}
    aria-label={ariaLabel || `Answer ${qNum}`}
    {...EXAM_TEXT_INPUT_PROPS}
    disabled={disabled}
    value={value}
    onChange={(event) => onAnswer(qNum, event.target.value)}
  />;
}

function GapWithNumber({ qNum, value, onAnswer, prefix = '', suffix = '', disabled = false }: {
  qNum: number; value: string; onAnswer(qNum: number, value: string): void; prefix?: string; suffix?: string; disabled?: boolean;
}) {
  return <span className="listening-next-gap" id={`q-${qNum}`} data-q-num={qNum}>
    {prefix ? <span><InlineText text={prefix} /> </span> : null}
    <span className="ielts-question-num">{qNum}</span>
    <GapInput qNum={qNum} value={value} onAnswer={onAnswer} disabled={disabled} />
    {suffix ? <span> <InlineText text={suffix} /></span> : null}
  </span>;
}

function Segment({ segment, answers, onAnswer, disabled = false }: { segment: any; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean }) {
  if (segment == null) return null;
  if (typeof segment !== 'object') return <InlineText text={String(segment)} />;
  const qNum = validListeningQNum(segment.q_num);
  if (qNum === null) return <InlineText text={String(segment.text || '')} />;
  return <GapWithNumber qNum={qNum} value={answers.get(qNum) || ''} onAnswer={onAnswer} prefix={segment.prefix || ''} suffix={segment.suffix || ''} disabled={disabled} />;
}

function FormTemplate({ template, answers, onAnswer, disabled = false }: { template: any; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean }) {
  const rows = Array.isArray(template?.rows) ? template.rows : [];
  return <div className="ielts-form-container">
    {template?.heading ? <div className="ielts-form-heading"><InlineText text={template.heading} /></div> : null}
    <div className="ielts-form-grid">{rows.map((row: any, index: number) => {
      if (!row || typeof row !== 'object') return null;
      const qNum = validListeningQNum(row.q_num);
      return <div className="ielts-form-row" key={index}>
        {row.label ? <span className="ielts-form-label"><InlineText text={row.label} />:</span> : null}
        {row.example != null ? <span className="ielts-form-example"><InlineText text={row.example} /> (Example)</span>
          : Array.isArray(row.segments) ? row.segments.map((segment: any, part: number) => <Segment key={part} segment={segment} answers={answers} onAnswer={onAnswer} disabled={disabled} />)
            : qNum !== null ? <GapWithNumber qNum={qNum} value={answers.get(qNum) || ''} onAnswer={onAnswer} prefix={row.prefix || ''} suffix={row.suffix || ''} disabled={disabled} />
              : <span><InlineText text={row.text || ''} /></span>}
      </div>;
    })}</div>
  </div>;
}

function TableTemplate({ template, answers, onAnswer, disabled = false }: { template: any; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean }) {
  const headers = Array.isArray(template?.headers) ? template.headers : [];
  const rows = Array.isArray(template?.rows) ? template.rows : [];
  return <div className="ielts-table-container">
    {template?.heading ? <div className="ielts-table-heading"><InlineText text={template.heading} /></div> : null}
    <table className="ielts-table"><thead><tr>{headers.map((header: any, index: number) => <th key={index}><InlineText text={String(header ?? '')} /></th>)}</tr></thead>
      <tbody>{rows.map((row: any, rowIndex: number) => <tr key={rowIndex}>{(Array.isArray(row) ? row : []).map((cell: any, cellIndex: number) => <td key={cellIndex}>
        {Array.isArray(cell) ? listeningTableCellLines(cell).map((line: any[], lineIndex: number) => <div className="ielts-table-line" key={lineIndex}>
          {line.map((segment, part) => <Fragment key={part}>{part ? ' ' : null}<Segment segment={segment} answers={answers} onAnswer={onAnswer} disabled={disabled} /></Fragment>)}
        </div>)
          : <Segment segment={cell} answers={answers} onAnswer={onAnswer} disabled={disabled} />}
      </td>)}</tr>)}</tbody>
    </table>
  </div>;
}

function NotesTemplate({ template, answers, onAnswer, disabled = false }: { template: any; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean }) {
  const groups = Array.isArray(template?.groups) ? template.groups : [];
  const items = (rows: any[]): ReactNode => <ul className="ielts-notes-list">{rows.map((item: any, index: number) => {
    if (!item || typeof item !== 'object') return null;
    const qNum = validListeningQNum(item.q_num);
    const hasNested = Array.isArray(item.items) && item.items.length > 0;
    if (qNum === null && !String(item.text || '').trim() && !hasNested) return null;
    return <li key={index}>
      {qNum !== null ? <GapWithNumber qNum={qNum} value={answers.get(qNum) || ''} onAnswer={onAnswer} prefix={item.prefix || ''} suffix={item.suffix || ''} disabled={disabled} /> : <InlineText text={String(item.text || '')} />}
      {hasNested ? items(item.items) : null}
    </li>;
  })}</ul>;
  return <div className="ielts-notes-container">
    {template?.heading ? <div className="ielts-notes-heading"><InlineText text={template.heading} /></div> : null}
    {groups.map((group: any, index: number) => {
      if (!group || typeof group !== 'object') return null;
      const headingSegments = Array.isArray(group.heading_segments) && group.heading_segments.length ? group.heading_segments : null;
      return <div className="ielts-notes-group" key={index}>
        {headingSegments || group.heading ? <div className="ielts-notes-group-heading">
          {headingSegments ? headingSegments.map((segment: any, part: number) => <Fragment key={part}>{part ? ' ' : null}<Segment segment={segment} answers={answers} onAnswer={onAnswer} disabled={disabled} /></Fragment>) : <InlineText text={group.heading} />}
        </div> : null}
        {items(noteTemplateTree(group.items || []))}
      </div>;
    })}
  </div>;
}

function SummaryTemplate({ template, questions, answers, onAnswer, disabled = false }: {
  template: any; questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean;
}) {
  const paragraph = String(template?.paragraph || '');
  const pieces = paragraph.split(/(\{\{Q\d+\}\})/);
  if (!paragraph) return <QuestionRows questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  return <div className="ielts-summary-paragraph">{pieces.map((piece, index) => {
    const match = /^\{\{Q(\d+)\}\}$/.exec(piece);
    if (!match) return <span key={index}><InlineText text={piece} /></span>;
    const qNum = Number(match[1]);
    return <GapWithNumber key={index} qNum={qNum} value={answers.get(qNum) || ''} onAnswer={onAnswer} disabled={disabled} />;
  })}</div>;
}

function SentenceTemplate({ template, questions, answers, onAnswer, disabled = false }: {
  template: any; questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean;
}) {
  const sentences = Array.isArray(template?.sentences) ? template.sentences : [];
  if (!sentences.length) return <QuestionRows questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  return <>{sentences.map((sentence: any) => {
    const qNum = validListeningQNum(sentence?.q_num);
    if (qNum === null) return null;
    return <div className="ielts-sentence-row" key={qNum}><GapWithNumber qNum={qNum} value={answers.get(qNum) || ''} onAnswer={onAnswer} prefix={sentence.prefix || ''} suffix={sentence.suffix || ''} disabled={disabled} /></div>;
  })}</>;
}

function QuestionRows({ questions, answers, onAnswer, disabled = false }: { questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean }) {
  return <>{questions.map((question) => {
    const qNum = Number(question.q_num);
    const prompt = String(question.prompt || '');
    return <div className="ielts-short-row" id={`q-${qNum}`} key={qNum}>
      <span className="ielts-question-num">{qNum}</span><span className="ielts-gap-prompt">
        <InlineText text={prompt} gap={<GapInput qNum={qNum} value={answers.get(qNum) || ''} onAnswer={onAnswer} disabled={disabled} />} />
      </span>
    </div>;
  })}</>;
}

function McqTemplate({ questions, answers, onAnswer, disabled = false }: { questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean }) {
  return <>{questions.map((question) => {
    const qNum = Number(question.q_num);
    const options = Array.isArray(question.options) ? question.options : [];
    if (!options.length) return <QuestionRows key={qNum} questions={[question]} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
    return <div className="ielts-mcq-question" id={`q-${qNum}`} key={qNum}>
      <div className="ielts-mcq-stem"><span className="ielts-question-num">{qNum}</span><InlineText text={question.prompt || ''} /></div>
      <div className="ielts-mcq-options" role="radiogroup" aria-label={`Question ${qNum}`}>{options.map((option: any) => {
        const value = optionValue(option);
        return <label className="ielts-mcq-option" key={value}>
          <input className="ft-q-input" data-q-num={qNum} type="radio" name={`q-${qNum}`} value={value} disabled={disabled} checked={answers.get(qNum) === value} onChange={() => onAnswer(qNum, value)} />
          <strong>{value}</strong><span className="ielts-mcq-option-text"><InlineText text={optionText(option)} /></span>
        </label>;
      })}</div>
    </div>;
  })}</>;
}

/** Address of the picture a block draws, '' when it has none. */
function listeningPicture(payload: any): string {
  return payload?.map_svg
    ? `data:image/svg+xml;utf8,${encodeURIComponent(String(payload.map_svg))}`
    : String(payload?.map_image_url || '');
}

function SelectTemplate({ payload, questions, answers, onAnswer, plan, disabled = false }: {
  payload: any; questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; plan?: boolean; disabled?: boolean;
}) {
  const metadata = payload?.metadata || {};
  const bank = Array.isArray(metadata.match_options) ? metadata.match_options : [];
  const letters = Array.isArray(metadata.letter_options) && metadata.letter_options.length
    ? metadata.letter_options.map(String)
    : bank.length ? bank.map(optionValue) : ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const image = listeningPicture(payload);
  const authoredHeading = typeof payload?.template?.heading === 'string' ? payload.template.heading.trim() : '';
  const first = Number(questions[0]?.q_num || 0);
  const last = Number(questions.at(-1)?.q_num || first);
  const imageAlt = authoredHeading || `Map or plan for questions ${first}${first === last ? '' : ` to ${last}`}`;
  return <div className={plan ? 'ielts-plan-container' : 'ielts-matching'}>
    {plan ? <div className="ielts-plan-image">{image ? <ExamImage className="ielts-map-rendered" src={image} alt={imageAlt} imageKey={first} /> : <p className="ielts-notice">The map for this exercise is unavailable.</p>}</div> : null}
    {!plan && bank.length ? <div className="ielts-match-bank"><ul className="ielts-match-bank__list">{bank.map((item: any) => <li key={optionValue(item)}><strong>{optionValue(item)}</strong> <InlineText text={optionText(item)} /></li>)}</ul></div> : null}
    <div className={plan ? 'ielts-plan-labels' : 'ielts-match-rows'}>{questions.map((question) => {
      const qNum = Number(question.q_num);
      return <div className={plan ? 'ielts-plan-row' : 'ielts-match-row'} id={`q-${qNum}`} key={qNum}>
        <span className="ielts-question-num">{qNum}</span><span><InlineText text={question.prompt || ''} /></span>
        <select className="ft-q-input ielts-gap-input" data-q-num={qNum} aria-label={`Answer ${qNum}`} disabled={disabled} value={answers.get(qNum) || ''} onChange={(event) => onAnswer(qNum, event.target.value)}>
          <option value="">—</option>{letters.map((letter: string) => <option value={letter} key={letter}>{letter}</option>)}
        </select>
      </div>;
    })}</div>
  </div>;
}

function MultiSelectTemplate({ payload, questions, answers, onAnswer, disabled = false }: {
  payload: any; questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean;
}) {
  const options = Array.isArray(payload?.metadata?.match_options) ? payload.metadata.match_options : [];
  const slots = questions.map((question) => Number(question.q_num));
  const choose = Number(payload?.metadata?.choose || slots.length || 2);
  const selected = slots.map((slot) => answers.get(slot)).filter(Boolean) as string[];
  return <div className="ielts-mc-group" id={slots[0] ? `q-${slots[0]}` : undefined} data-q-group={slots.join(' ')} role="group" aria-label={`Answers ${slots.join(' to ')}`}>
    {options.map((option: any) => {
      const value = optionValue(option);
      const checked = selected.includes(value);
      return <label className="ielts-mc-opt" key={value}>
        <input type="checkbox" data-q-num={slots[0]} value={value} checked={checked} disabled={disabled || (!checked && selected.length >= choose)} onChange={(event) => {
          const next = event.target.checked ? [...selected, value] : selected.filter((item) => item !== value);
          slots.forEach((slot, index) => onAnswer(slot, next[index] || ''));
        }} />
        <span><strong>{value}</strong> <InlineText text={optionText(option)} /></span>
      </label>;
    })}
  </div>;
}

function MatchingMatrixTemplate({ payload, questions, answers, onAnswer, disabled = false }: {
  payload: any; questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean;
}) {
  const bank = Array.isArray(payload?.metadata?.match_options) ? payload.metadata.match_options : [];
  if (!bank.length) return <SelectTemplate payload={payload} questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  return <div className="listening-next-match-layout">
    <div className="listening-next-match-table-wrap"><table className="listening-next-match-table">
      <thead><tr><th scope="col">Item</th>{bank.map((option: any) => <th scope="col" key={optionValue(option)}>{optionValue(option)}</th>)}</tr></thead>
      <tbody>{questions.map((question) => {
        const qNum = Number(question.q_num);
        return <tr id={`q-${qNum}`} key={qNum} className={answers.has(qNum) ? 'is-answered' : ''}>
          <th scope="row"><span className="ielts-question-num">{qNum}</span><InlineText text={question.prompt || ''} /></th>
          {bank.map((option: any) => {
            const value = optionValue(option);
            return <td key={value}><label aria-label={`Question ${qNum}: ${value}`}><input data-q-num={qNum} type="radio" name={`q-${qNum}`} value={value} disabled={disabled} checked={answers.get(qNum) === value} onChange={() => onAnswer(qNum, value)} /></label></td>;
          })}
        </tr>;
      })}</tbody>
    </table></div>
    <aside className="listening-next-match-bank" aria-label="Matching options"><strong>Options</strong><ul>{bank.map((option: any) => <li key={optionValue(option)}><b>{optionValue(option)}</b> <InlineText text={optionText(option)} /></li>)}</ul></aside>
  </div>;
}

function FlowChartTemplate({ payload, questions, answers, onAnswer, disabled = false }: {
  payload: any; questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean;
}) {
  const template = payload.template;
  const bank = Array.isArray(payload?.metadata?.match_options) ? payload.metadata.match_options : [];
  const letters = Array.isArray(payload?.metadata?.letter_options) && payload.metadata.letter_options.length
    ? payload.metadata.letter_options.map(String)
    : bank.map(optionValue);
  const renderedStepQNums = listeningTemplateRenderedQNums('flow_chart_completion', template);
  const renderableSteps = (Array.isArray(template?.steps) ? template.steps : []).filter(
    (step: any) => step && typeof step === 'object'
      && (validListeningQNum(step.q_num) !== null || String(step.text || '').trim() !== ''),
  );
  const missingQuestions = (Array.isArray(questions) ? questions : []).filter((question: any) => {
    const qNum = validListeningQNum(question?.q_num);
    return qNum !== null && !renderedStepQNums.has(qNum);
  });
  return <div className="listening-next-flow-chart">
    {bank.length ? <aside className="listening-next-match-bank" aria-label="Flow chart options"><strong>Options</strong><ul>{bank.map((option: any) => <li key={optionValue(option)}><b>{optionValue(option)}</b> <InlineText text={optionText(option)} /></li>)}</ul></aside> : null}
    {template.heading ? <h3><InlineText text={template.heading} /></h3> : null}
    <ol className="listening-next-flow-steps" aria-label="Flow chart stages">{renderableSteps.map((step: any, index: number) => {
      const qNum = validListeningQNum(step.q_num);
      return <li key={qNum !== null ? `q-${qNum}-${index}` : `text-${index}`}>
        {qNum !== null ? <div className="listening-next-flow-step" id={`q-${qNum}`}>
          <span className="ielts-question-num">{qNum}</span>
          <InlineText text={step.prefix || ''} />
          {letters.length ? <select className="ft-q-input ielts-gap-input" data-q-num={qNum} aria-label={`Answer ${qNum}`} disabled={disabled} value={answers.get(qNum) || ''} onChange={(event) => onAnswer(qNum, event.target.value)}>
            <option value="">—</option>{letters.map((letter: string) => <option key={letter} value={letter}>{letter}</option>)}
          </select> : <GapInput qNum={qNum} value={answers.get(qNum) || ''} onAnswer={onAnswer} disabled={disabled} />}
          <InlineText text={step.suffix || ''} />
        </div> : <div className="listening-next-flow-step"><InlineText text={step.text || ''} /></div>}
        {index < renderableSteps.length - 1 ? <span className="listening-next-flow-arrow" aria-hidden="true">↓</span> : null}
      </li>;
    })}</ol>
    {missingQuestions.length ? (
      letters.length ? <div className="ielts-match-rows">{missingQuestions.map((question: any) => {
        const qNum = Number(question.q_num);
        return <div className="ielts-match-row" id={`q-${qNum}`} key={qNum}>
          <span className="ielts-question-num">{qNum}</span><span><InlineText text={question.prompt || ''} /></span>
          <select className="ft-q-input ielts-gap-input" data-q-num={qNum} aria-label={`Answer ${qNum}`} disabled={disabled} value={answers.get(qNum) || ''} onChange={(event) => onAnswer(qNum, event.target.value)}>
            <option value="">—</option>{letters.map((letter: string) => <option key={letter} value={letter}>{letter}</option>)}
          </select>
        </div>;
      })}</div> : <QuestionRows questions={missingQuestions} answers={answers} onAnswer={onAnswer} disabled={disabled} />
    ) : null}
  </div>;
}

function KeepChangeTemplate({ questions, answers, onAnswer, disabled = false }: {
  questions: any[]; answers: AnswerMap; onAnswer(q: number, v: string): void; disabled?: boolean;
}) {
  return <div className="listening-keep-change">{questions.map((question) => {
    const qNum = Number(question.q_num);
    const answer = listeningKeepChangeAnswer(answers.get(qNum));
    return <fieldset key={qNum} id={`q-${qNum}`} data-q-num={qNum}>
      <legend><span className="ielts-question-num">{qNum}</span> <InlineText text={question.printed_value ?? question.prompt} /></legend>
      <div className="listening-keep-change-choices">{['KEEP', 'CHANGE'].map((choice) => <label key={choice}>
        <input type="radio" name={`keep-change-${qNum}`} value={choice} disabled={disabled} checked={answer.choice === choice}
          aria-label={`${choice} — Question ${qNum}`}
          onChange={() => onAnswer(qNum, choice === 'KEEP' ? 'KEEP' : 'CHANGE: ')} /> {choice}
      </label>)}</div>
      <label htmlFor={`keep-change-text-${qNum}`}>Corrected value — Question {qNum}</label>
      <input type="text" id={`keep-change-text-${qNum}`} className="ft-q-input" data-q-num={qNum}
        {...EXAM_TEXT_INPUT_PROPS} disabled={disabled || answer.choice !== 'CHANGE'} required={answer.choice === 'CHANGE'}
        value={answer.text} onChange={(event) => onAnswer(qNum, `CHANGE: ${event.target.value}`)} />
    </fieldset>;
  })}</div>;
}

function Exercise({ exercise, answers, saveStates, onAnswer, disabled = false }: {
  exercise: any; answers: AnswerMap; saveStates: SaveMap; onAnswer(q: number, v: string): void; disabled?: boolean;
}) {
  const payload = exercise?.payload || {};
  const questions = Array.isArray(payload.questions) ? payload.questions : (Array.isArray(payload.items) ? payload.items : []);
  const kind = String(payload.template_kind || payload.variant || exercise?.variant || exercise?.exercise_type || '');
  const template = payload.template || {};
  const first = Number(questions[0]?.q_num || 0);
  const last = Number(questions.at(-1)?.q_num || first);
  const templateCoversQuestions = listeningTemplateCoversQuestions(kind, template, questions);
  const flowHasRenderableSteps = kind === 'flow_chart_completion'
    && payload.metadata?.flow_direction === 'top_to_bottom'
    && Array.isArray(template.steps)
    && template.steps.some((step: any) => (
      step && typeof step === 'object'
      && (validListeningQNum(step.q_num) !== null || String(step.text || '').trim() !== '')
    ));
  const hasFlowOptionsBank = Boolean(
    (Array.isArray(payload.metadata?.match_options) && payload.metadata.match_options.length)
    || (Array.isArray(payload.metadata?.letter_options) && payload.metadata.letter_options.length),
  );
  let content: ReactNode;
  if (kind === 'keep_change') content = <KeepChangeTemplate questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'form_completion' && templateCoversQuestions) content = <FormTemplate template={template} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'table_completion' && templateCoversQuestions) content = <TableTemplate template={template} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'notes_completion' && templateCoversQuestions) content = <NotesTemplate template={template} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'summary_completion' && templateCoversQuestions) content = <SummaryTemplate template={template} questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'sentence_completion' && templateCoversQuestions) content = <SentenceTemplate template={template} questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'flow_chart_completion' && flowHasRenderableSteps) content = <FlowChartTemplate payload={payload} questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'flow_chart_completion' && hasFlowOptionsBank) content = <SelectTemplate payload={payload} questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'mcq_3option') content = <McqTemplate questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'mcq_multi') content = <MultiSelectTemplate payload={payload} questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (kind === 'matching') content = <MatchingMatrixTemplate payload={payload} questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  else if (['mcq_letter_label', 'plan_label'].includes(kind)) content = <SelectTemplate payload={payload} questions={questions} answers={answers} onAnswer={onAnswer} plan disabled={disabled} />;
  else content = <QuestionRows questions={questions} answers={answers} onAnswer={onAnswer} disabled={disabled} />;
  const affected = disabled ? [] : questions.map((question: any) => Number(question.q_num)).filter((qNum: number) => saveStates.has(qNum));
  const supportingVisual = !['mcq_letter_label', 'plan_label'].includes(kind)
    ? String(payload.map_image_url || '')
    : '';
  const supportingVisualAlt = kind === 'flow_chart_completion'
    ? `Flow chart for questions ${first}${first === last ? '' : ` to ${last}`}`
    : `Visual for questions ${first}${first === last ? '' : ` to ${last}`}`;
  const instructionParts = listeningInstructionParts(payload.instruction || payload.instructions);
  const flowLetters = Array.isArray(payload?.metadata?.letter_options) && payload.metadata.letter_options.length
    ? payload.metadata.letter_options
    : Array.isArray(payload?.metadata?.match_options) ? payload.metadata.match_options : [];
  const hasGapInputs = kind === 'keep_change'
    || (['form_completion', 'table_completion', 'notes_completion', 'summary_completion', 'sentence_completion'].includes(kind) && templateCoversQuestions)
    || (kind === 'flow_chart_completion' && flowHasRenderableSteps && flowLetters.length === 0)
    || (kind === 'flow_chart_completion' && !flowHasRenderableSteps && !hasFlowOptionsBank)
    || (kind === 'mcq_3option' && questions.some((question: any) => !Array.isArray(question?.options) || !question.options.length))
    || (!['keep_change', 'form_completion', 'table_completion', 'notes_completion', 'summary_completion', 'sentence_completion', 'flow_chart_completion', 'mcq_3option', 'mcq_multi', 'matching', 'mcq_letter_label', 'plan_label'].includes(kind))
    || (['form_completion', 'table_completion', 'notes_completion', 'summary_completion', 'sentence_completion'].includes(kind) && !templateCoversQuestions);
  const showTelexHint = hasGapInputs && questions.some((question: any) => {
    const qNum = validListeningQNum(question?.q_num);
    if (qNum === null) return false;
    const raw = answers.get(qNum) || '';
    const value = kind === 'keep_change' ? listeningKeepChangeAnswer(raw).text : raw;
    return hasVietnameseLetters(value);
  });
  return <section className="ielts-question-block" data-template-kind={kind}>
    {questions.length ? <div className="ielts-block-header">{first === last ? `Question ${first}` : `Questions ${first}–${last}`}</div> : null}
    {instructionParts.length ? <div className="ielts-instruction">{instructionParts.map((part: any, index: number) => <p className={part.role ? `is-${part.role}` : undefined} key={index}><InlineText text={part.text} /></p>)}</div> : null}
    {supportingVisual ? <figure className="listening-next-supporting-visual"><ExamImage className="ielts-map-rendered" src={supportingVisual} alt={supportingVisualAlt} imageKey={first} /></figure> : null}
    {content}
    {hasGapInputs ? <p className="lr-telex-hint" role="status">{showTelexHint ? TELEX_WARNING_TEXT : ''}</p> : null}
    {/* Shown only once a save has failed: while one runs the line pushed the next group away from the learner's tap,
        so then it is for screen readers and the bar at the bottom shows the save to everyone. */}
    {affected.length ? <small className={affected.some((qNum: number) => saveStates.get(qNum) === 'failed') ? 'listening-next-exercise-save' : 'vh'} role="status">Questions {affected.join(', ')} have not finished saving.</small> : null}
  </section>;
}

export function ResultView({ result, attempt, test, from: rawFrom, sittingId, classItem, adminPreview, onRetry }: {
  result: any; attempt: Attempt | null; test: ListeningTest; from: string | null; sittingId: string | null; classItem?: string | null; adminPreview?: boolean; onRetry?: () => void;
}) {
  const from = rawFrom || (classItem ? 'my-class' : null);
  const [nextTest, setNextTest] = useState<NextListeningTestLink | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const fetchPage = async (path: string, signal?: AbortSignal) => {
      if (window.api?.getWith) return window.api.getWith(path, undefined, { signal, noRedirect: true });
      if (window.api?.get) return window.api.get(path);
      return null;
    };
    void fetchNextListeningTest({
      fetchPage,
      currentId: test?.id,
      currentCatalogId: test?.test_id || null,
      testType: test?.test_type || null,
      from,
      adminPreview,
      sittingId,
      classItem,
      signal: controller.signal,
    }).then((resolved) => {
      if (!controller.signal.aborted) setNextTest(resolved);
    });
    return () => controller.abort();
  }, [adminPreview, classItem, from, sittingId, test?.id, test?.test_id, test?.test_type]);

  const drill = classItem ? test.skill_drill_homework : null;
  const drillDictationHref = drill?.sections?.length
    ? listeningDictationHref(test.id, classItem) : null;
  const rows = Array.isArray(result?.per_question) ? result.per_question : [];
  const scoredRows = rows.filter((row: any) => !row.self_check);
  const maxScore = Number(result?.max_score ?? scoredRows.length);
  const score = Number.isFinite(Number(result?.score)) ? Number(result.score) : rows.filter((row: any) => row.correct).length;
  const selfCheckCount = Number(result?.self_check_count ?? rows.filter((row: any) => row.self_check).length);
  const selfCheckOnly = result?.score_mode === 'self_check_only' || (rows.length > 0 && maxScore === 0);
  const mixed = result?.score_mode === 'mixed' || (maxScore > 0 && selfCheckCount > 0);
  const bandLabel = selfCheckOnly ? 'Không chấm điểm' : mixed ? `Không quy đổi band · ${selfCheckCount} câu tự đối chiếu` : maxScore !== 40 ? 'Không quy đổi band' : result?.band_estimate == null ? '<4.0' : Number(result.band_estimate).toFixed(1);
  const outcomes = examResultOutcomes(scoredRows);
  const accuracy = maxScore ? Math.round((score / maxScore) * 100) : 0;
  const fullTest = !isPracticeListeningTest(test) && maxScore === 40;
  const textBandLabel = selfCheckOnly || mixed || maxScore !== 40;
  const parts = listeningResultParts(rows, test.sections, questionsForSection);
  return <main className="exam-result-shell listening-next-result">
    <section className="exam-result-page" aria-labelledby="listening-result-title">
      <header className="exam-result-heading"><div><p className="exam-result-eyebrow">{fullTest ? 'LISTENING · HOÀN THÀNH FULL TEST' : 'LISTENING · HOÀN THÀNH'}</p><h1 id="listening-result-title">Kết quả</h1><p>{test.title}</p></div><span className="exam-result-status">{drill?.dictation_required ? "Đã nộp phần nghe · Còn chép chính tả" : "Đã nộp"}</span></header>
      <ClassLateNote kind="listening" attemptId={attempt?.attempt_id} classWork={!adminPreview && (Boolean(classItem) || from === 'my-class')} />

      <section className="exam-result-hero" aria-label="Tổng quan kết quả">
        <div className="exam-result-band"><span>Band ước lượng</span><strong className={textBandLabel ? 'listening-next-band-label' : undefined}>{bandLabel}</strong><small>Kết quả luyện tập</small></div>
        {selfCheckOnly ? <p>Đã hoàn thành · {selfCheckCount} câu tự đối chiếu</p> : <div className="exam-result-metrics">
          <div><span>Đúng</span><strong>{score}<small>/{maxScore}</small></strong></div>
          <div><span>Chính xác</span><strong>{maxScore === 0 ? '—' : <>{accuracy}<small>%</small></>}</strong></div>
          <div><span>Sai</span><strong>{outcomes.incorrect}</strong></div>
          <div><span>Chưa làm</span><strong>{outcomes.unanswered}</strong></div>
        </div>}
      </section>

      {!selfCheckOnly && parts.length ? <section className="exam-result-parts" aria-labelledby="listening-result-parts"><div className="exam-result-section-heading"><div><p>CHI TIẾT THEO PHẦN</p><h2 id="listening-result-parts">Kết quả từng phần</h2></div></div><div className="exam-result-part-grid">{parts.map(({ part, correct, total }) => <div className="exam-result-part" key={part}><div><span>Part {part}</span><strong>{correct}/{total}</strong></div><div className="exam-result-progress" aria-label={`Part ${part}: ${correct} đúng trên ${total} câu`}><span style={{ width: `${Math.round((correct / total) * 100)}%` }} /></div></div>)}</div></section> : null}

      <section className="exam-result-review-card" aria-labelledby="listening-result-review-title"><div className="exam-result-section-heading"><div><p>BẢN ĐỒ CÂU HỎI</p><h2 id="listening-result-review-title">Tổng quan {rows.length} câu</h2></div>{!selfCheckOnly && <div className="exam-result-legend" aria-label="Chú giải"><span className="is-correct" />Đúng <span className="is-wrong" />Sai <span className="is-empty" />Chưa làm</div>}</div><div className="exam-result-question-map">{rows.map((row: any) => {
        if (row.self_check) return <span aria-label={`Câu ${row.q_num}: Tự đối chiếu`} key={row.q_num}>{row.q_num}</span>;
        const empty = !String(row.user_answer ?? '').trim();
        return <span className={empty ? 'is-empty' : row.correct ? 'is-correct' : 'is-wrong'} aria-label={`Câu ${row.q_num}: ${empty ? 'chưa làm' : row.correct ? 'đúng' : 'sai'}`} key={row.q_num}>{row.q_num}</span>;
      })}</div></section>

      <section className="exam-result-next-step" aria-labelledby="listening-next-title"><div><p className="exam-result-eyebrow">BƯỚC TIẾP THEO</p><h2 id="listening-next-title">Làm gì tiếp</h2><p>{selfCheckOnly ? 'Đối chiếu đáp án với transcript và giải thích cho từng câu.' : examResultNextStepSummaryVi(outcomes, 'Nghe lại đoạn liên quan và đối chiếu transcript cùng giải thích chi tiết.')}</p></div><div className="exam-result-actions">{attempt ? <a className="ft-control-btn" href={listeningReviewHref(attempt.attempt_id, from, { classItem })}>{selfCheckOnly ? 'Đối chiếu đáp án' : 'Xem lại đáp án'} <span aria-hidden="true">→</span></a> : null}{onRetry ? <button className="ft-control-btn ghost" type="button" onClick={onRetry}>Làm lại đề này</button> : null}{nextTest ? <a className="ft-control-btn" href={nextTest.href}>Đề tiếp: {nextTest.title} <span aria-hidden="true">→</span></a> : null}{drillDictationHref ? <a className="ft-control-btn" href={drillDictationHref}>{drill.dictation_required ? 'Làm phần chép chính tả bắt buộc' : 'Chép chính tả (tùy chọn)'}</a> : !classItem && !drill && <a className="ft-control-btn ghost" href={listeningDictationHref(test.id)}>Chép chính tả</a>}<a className="ft-control-btn ghost" href={listeningLibraryHref(from, sittingId)}>Về danh sách đề</a>{onRetry && classItem ? <p className="exam-result-retry-note">Làm lại chỉ để luyện thêm, không đổi điểm ở lớp.</p> : null}</div></section>
    </section>
  </main>;
}

export function ListeningTestSession() {
  const { status, user } = useAuth();
  const [params, setParams] = useState<ReturnType<typeof listeningTestParams> | null>(null);
  // Only a mock sitting is timed; the copy of an ordinary test must not mention a timer.
  const timedByMock = Boolean(params?.sittingId || params?.mockEmbed);
  const [phase, setPhase] = useState<ListeningPhase>('loading');
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  // D-442: the attempt is pinned to the removed legacy page; show the notice, never navigate there.
  const [retiredAttempt, setRetiredAttempt] = useState(false);
  const [error, setError] = useState('');
  // A start the server refused for a reason other than the connection: its only ways on, in order.
  const [errorLinks, setErrorLinks] = useState<Array<{ href: string; label: string }> | null>(null);
  // Why "Start a new attempt" stopped, shown on the pre-start screen.
  const [startNotice, setStartNotice] = useState('');
  // The learner's previous attempt is gone (closed here, or expired): the next press only creates.
  const previousGoneRef = useRef<'discarded' | 'expired' | null>(null);
  const startingRef = useRef<{ owner: string | undefined } | null>(null);
  const [otherAttempt, setOtherAttempt] = useState<OtherOpenAttempt | null>(null);
  /** Not 0: the server has just refused a start that would close more than the learner agreed to; ask again. */
  const [askAgain, setAskAgain] = useState(0);
  const ownerIdRef = useRef(user?.id);
  useLayoutEffect(() => { ownerIdRef.current = user?.id; }, [user?.id]);
  const [cambridgeBlocked, setCambridgeBlocked] = useState(false);
  const [testData, setTestData] = useState<ListeningTest | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [resumeAvailable, setResumeAvailable] = useState(false);
  const [admissionRequired, setAdmissionRequired] = useState(false);
  const [answers, setAnswers] = useState<AnswerMap>(() => new Map());
  const answersRef = useRef<AnswerMap>(answers);
  const [saveStates, setSaveStates] = useState<SaveMap>(() => new Map());
  const [activeSection, setActiveSection] = useState(1);
  const [currentQuestion, setCurrentQuestion] = useState<number | null>(null);
  // A multi-answer group carries its FIRST number on every box, so the focus a jump
  // makes must not move the current question back from 22 to 21.
  const jumpFocusRef = useRef(false);
  const [previewFlags, setPreviewFlags] = useState<Set<number>>(() => new Set());
  const [audioPromptOpen, setAudioPromptOpen] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submitBlocked, setSubmitBlocked] = useState('');
  const [nothingSavedVisible, setNothingSavedVisible] = useState(false);
  const triedSaveAtRef = useRef<number | null>(null);
  const serverHasOneRef = useRef(false);
  const nothingReportedRef = useRef(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const bufferingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // D-441: per-attempt buffering totals (kept per attempt across reloads in this tab).
  const bufferStatsRef = useRef(createListeningBufferStats());
  const bufferContextRef = useRef<{ attemptId: string | null; mode: 'practice' | 'exam'; preview: boolean; active: boolean }>({ attemptId: null, mode: 'exam', preview: false, active: false });
  // Best effort, never awaited: 'final' after the submit request, 'partial' (keepalive) on pagehide.
  const reportBuffering = useCallback((kind: 'final' | 'partial' = 'final') => {
    const context = bufferContextRef.current;
    if (!context.attemptId || context.preview) return;
    sendListeningBufferEvent(bufferStatsRef.current, { attemptId: context.attemptId, mode: context.mode }, { kind, keepalive: kind === 'partial' });
  }, []);
  const [playbackStarted, setPlaybackStarted] = useState(false);
  const [audioEnded, setAudioEnded] = useState(false);
  const [audioError, setAudioError] = useState('');
  const [audioRetrying, setAudioRetrying] = useState(false);
  const [audioReloadKey, setAudioReloadKey] = useState(0);
  const [resumeOffset, setResumeOffset] = useState<number | null>(null);
  // The last Part the recording itself opened. A Part the learner opens by hand stays open
  // until the recording reaches the next Part (LISTENING-PART-SNAPBACK-1).
  const reachedPartRef = useRef(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // Where this attempt's audio got to. A tag that failed before its metadata
  // reports currentTime 0, so a reload cannot read the position from it.
  const lastAudioPositionRef = useRef<number | null>(null);
  const sampleAudioRef = useRef<HTMLAudioElement | null>(null);
  const [samplePlaying, setSamplePlaying] = useState(false);
  const [sampleError, setSampleError] = useState('');
  const isActiveAudioPhase = phase === 'inprogress' || phase === 'submitting';
  const isActiveAudioPhaseRef = useRef(isActiveAudioPhase);
  isActiveAudioPhaseRef.current = isActiveAudioPhase;
  // EXAMLISTENT-0070 FR-001: read once with the link; flag off keeps every
  // request and the DOM of the existing player.
  const [examRoom, setExamRoom] = useState(false);
  const examRoomRef = useRef(examRoom);
  examRoomRef.current = examRoom;
  const audioErrorRef = useRef(audioError);
  audioErrorRef.current = audioError;
  const audioEndedRef = useRef(audioEnded);
  audioEndedRef.current = audioEnded;
  const audioSessionTokenRef = useRef(0);
  // LIS-AUDIO-STALL-NO-RELOAD-1: a wait this long counts as failed audio. The tag keeps loading, so
  // the audio may still come back by itself; `at` is where it stopped.
  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stallRef = useRef<{ at: number } | null>(null);
  const showStallRef = useRef<() => void>(() => {});
  // Counts every time the audio plays on, so a reload that was still reading the paper knows to stop.
  const audioResumesRef = useRef(0);

  const clearBufferingTimer = useCallback(() => {
    if (bufferingTimerRef.current !== null) {
      clearTimeout(bufferingTimerRef.current);
      bufferingTimerRef.current = null;
    }
    if (stallTimerRef.current !== null) {
      clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
  }, []);

  const stopBuffering = useCallback(() => {
    clearBufferingTimer();
    bufferWaitEnded(bufferStatsRef.current);
    setBuffering(false);
  }, [clearBufferingTimer]);

  const startBufferingDelay = useCallback(() => {
    if (!isActiveAudioPhaseRef.current || audioErrorRef.current || audioEndedRef.current) return;
    const sessionToken = audioSessionTokenRef.current;
    // Counted from the first `waiting`; a repeated one does not start it again.
    if (stallTimerRef.current === null) {
      stallTimerRef.current = setTimeout(() => {
        stallTimerRef.current = null;
        if (!isActiveAudioPhaseRef.current || audioErrorRef.current || audioEndedRef.current) return;
        if (sessionToken !== audioSessionTokenRef.current) return;
        showStallRef.current();
      }, AUDIO_STALL_MS);
    }
    if (bufferingTimerRef.current !== null) return;
    bufferWaitStarted(bufferStatsRef.current);
    bufferingTimerRef.current = setTimeout(() => {
      bufferingTimerRef.current = null;
      if (!isActiveAudioPhaseRef.current || audioErrorRef.current || audioEndedRef.current) return;
      if (sessionToken !== audioSessionTokenRef.current) return;
      bufferWaitCounted(bufferStatsRef.current);
      setBuffering(true);
    }, 1000);
  }, []);

  const applyAudioError = useCallback((nextError: string) => {
    audioErrorRef.current = nextError;
    stallRef.current = null;
    if (nextError) stopBuffering();
    setAudioError(nextError);
  }, [stopBuffering]);

  const prepareAudioError = useCallback(() => {
    const msg = examRoomRef.current ? roomAudioError('load', { online: navigator.onLine, started: playbackStarted, timedByMock }) : navigator.onLine
      ? (timedByMock ? 'Unable to load audio. Reload the audio; the test timer continues.' : 'Unable to load audio. Reload the audio to continue.')
      : 'You are offline and audio was interrupted. Keep this tab open; audio will reload when the connection returns.';
    audioErrorRef.current = msg;
    stallRef.current = null;
    stopBuffering();
    return msg;
  }, [playbackStarted, stopBuffering, timedByMock]);
  showStallRef.current = () => {
    setAudioError(prepareAudioError());
    stallRef.current = { at: audioRef.current?.currentTime ?? 0 };
    // The current player's Play dialog waits with the first Play and would cover "Reload audio". In the
    // new room it is a line of text above the paper: it stays, so the paper does not move.
    if (!examRoomRef.current) setAudioPromptOpen(false);
  };
  /** The audio plays on by itself: a stall is over, and so is a reload that has not replaced the tag yet. */
  const audioResumed = useCallback(() => {
    audioResumesRef.current += 1;
    if (!stallRef.current) return;
    applyAudioError('');
    setAudioRetrying(false);
  }, [applyAudioError]);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [roomSession, setRoomSession] = useState<ExamRoomSession>('active');
  const [roomSubmit, setRoomSubmit] = useState<{ outcome: ListeningRoomSubmit['outcome']; message: string | null }>({ outcome: 'idle', message: null });
  const [roomNotice, setRoomNotice] = useState('');
  const [closedElsewhere, setClosedElsewhere] = useState<ClosedElsewhereState | null>(null);
  const closedElsewhereRef = useRef<ClosedElsewhereState | null>(null);
  closedElsewhereRef.current = closedElsewhere;
  const saveRereadRef = useRef<{ attemptId: string; promise: Promise<boolean> } | null>(null);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const ackedRef = useRef<Map<number, string>>(new Map());
  const replayRef = useRef<Array<{ q: string; value: string; server: string | null }>>([]);
  const ackedForRef = useRef<string | null>(null);
  const canWriteRef = useRef(true);
  // The browser's one-writing-tab lock alone; `canWriteRef` also needs the server's write lease.
  const tabRightRef = useRef(true);
  const savesOnTheWayRef = useRef(new Set<Promise<unknown>>());
  const [tabRight, setTabRight] = useState(true);
  const nonRoomCanEditRef = useRef(true);
  const nonRoomCanPersistRef = useRef<() => boolean>(() => true);
  const nonRoomCanSubmitRef = useRef<() => boolean>(() => true);
  const nonRoomSubmittingRef = useRef(false);
  const submitOwnerRef = useRef<string | null>(null);
  submitOwnerRef.current = attempt && user?.id ? `${user.id}:${attempt.attempt_id}` : null;
  const stopNonRoomTabGuardRef = useRef<() => Promise<void>>(async () => {});
  // LISTENLEASE-0105: the guarded save's token and state (FR-004 to FR-006).
  const leaseRef = useRef<{ guarded: boolean; token: string | null; ttl: number; lost: boolean }>({ guarded: false, token: null, ttl: 60, lost: false });
  const ackedSeedRef = useRef<Map<number, string> | null>(null);
  // `pending`: the tab guard has not yet made this tab the writer, so no lease was taken (FR-003).
  const leaseStateRef = useRef<LeaseState>('idle');
  // Reactive twin of `leaseStateRef`, which moves first: a field is never open while `updateAnswer` ignores it.
  const [leaseState, setLeaseState] = useState<LeaseState>('idle');
  const moveLease = useCallback((next: LeaseState) => { leaseStateRef.current = next; setLeaseState(next); }, []);
  const leaseReadyRef = useRef<{ promise: Promise<void>; resolve: () => void }>({ promise: Promise.resolve(), resolve: () => {} });
  const leaseBusyRef = useRef(false);
  const leaseRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaseFailuresRef = useRef(0);
  const leaseUnmountedRef = useRef(false);
  const applyLeaseRef = useRef<(initial: boolean) => Promise<void>>(async () => {}); // always the latest callback, so a late request never re-enters with an old attempt
  const leaseGenRef = useRef(0); // bumped by enterAttempt and unmount: a request that answers later schedules nothing
  const leaseOnlineRef = useRef<(() => void) | null>(null);
  const divergencesRef = useRef<Divergence[]>([]);
  // The base each open divergence's local-copy entry was typed against (undefined = unknown); never the stored value.
  const divergenceBaseRef = useRef<Map<number, string | null | undefined>>(new Map());
  const [divergences, setDivergences] = useState<Divergence[]>([]);
  const [leaseLost, setLeaseLost] = useState(false);
  // Reactive twin of `leaseRef.current.guarded`, so the renewal timer starts once the lease is taken.
  const [leaseGuarded, setLeaseGuarded] = useState(false);
  const [leaseTaking, setLeaseTaking] = useState(false);
  const [leaseStopped, setLeaseStopped] = useState(false);
  // The learner took this tab back: the lease is asked for without a second press (item 1230).
  const [leaseResuming, setLeaseResuming] = useState(false);
  const leaseAgainRef = useRef(false); // the tab came back while a request was running: ask once more after it
  // The server no longer takes answers for this attempt: nothing here can be saved or asked for again.
  const leaseClosedRef = useRef(false);
  const [leaseClosed, setLeaseClosed] = useState(false);
  const [volume, setVolume] = useState(1);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const [textSize, setTextSize] = useState<ListeningTextSize>('medium');
  // Exam room, practice audio only: the speed and A–B loop buttons of the shared player.
  const [practiceSpeed, setPracticeSpeed] = useState(1);
  const practiceSpeedRef = useRef(1);
  const [practiceLoop, setPracticeLoop] = useState<PracticeLoop>({});
  const practiceLoopRef = useRef<PracticeLoop>({});
  const loopControlsRef = useRef(true);
  const changePracticeLoop = useCallback((next: PracticeLoop) => { practiceLoopRef.current = next; setPracticeLoop(next); }, []);
  const roomRetryRef = useRef<{ timer?: ReturnType<typeof setTimeout>; online?: () => void }>({});
  const drillPlayback = useListeningDrillPlayback(
    testData?.skill_drill_homework ? attempt?.attempt_id : undefined,
    'listening', ['inprogress', 'submitting'].includes(phase), () => audioRef.current,
    `${testData?.audio_url || ''}:${audioReloadKey}`,
  );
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
  const bootKeyRef = useRef<string | null>(null);
  const clockOffsetMsRef = useRef(0);
  const autoEnteredMockRef = useRef(false);
  const audioDialogRef = useRef<HTMLElement>(null);
  const audioPlayRef = useRef<HTMLButtonElement>(null);
  const submitDialogRef = useRef<HTMLElement>(null);
  const submitCancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => { answersRef.current = answers; }, [answers]);
  // The link is read at once; the page starts (`params`) only when the room is known.
  const roomFlag = useExamRoomFlag('listening');
  const linkRef = useRef<ReturnType<typeof listeningTestParams> | null>(null);
  useEffect(() => {
    try { linkRef.current = listeningTestParams(window.location.search); }
    // G02-T11: no valid test in the link → back to Listening with a notice.
    catch { leaveForParent('/listening'); }
  }, []);
  useEffect(() => {
    if (roomFlag === null || !linkRef.current) return;
    setExamRoom(roomFlag);
    setParams(linkRef.current);
  }, [roomFlag]);

  const isFullListeningEntry = Boolean(
    !params?.classItem
    && !params?.adminPreview
    && ((testData && !isPracticeListeningTest(testData, { sittingId: params?.sittingId }) && String(testData.test_type || 'full') === 'full') || admissionRequired),
  );
  const listeningAttemptActive = Boolean(attempt?.attempt_id && ['inprogress', 'submitting'].includes(phase));
  const phoneGate = useFullTestGate({
    attemptActive: listeningAttemptActive,
    preferOuterViewport: Boolean(params?.mockEmbed),
  });
  const shouldCheckLiveMock = Boolean(
    params?.sittingId
    && isFullListeningEntry
    && !resumeAvailable
    && phoneGate.decision === 'blocked',
  );
  const liveMockAuth = useLiveMockSectionAuthorization({
    enabled: shouldCheckLiveMock,
    sittingId: params?.sittingId,
    section: 'listening',
    paperId: testData?.id || params?.testId,
  });
  const mockSectionPermitted = liveMockAuth === 'authorized';
  const mockSectionChecking = shouldCheckLiveMock && (liveMockAuth === 'idle' || liveMockAuth === 'checking');
  const allowNarrowSectionEntry = phoneGate.decision === 'allowed' || mockSectionPermitted;

  const flagApi = useAttemptReviewFlags({
    attemptId: attempt?.attempt_id, domain: 'listening', ownerScope: user?.id || '',
    enabled: !!attempt && status === 'signed-in' && !['results', 'sealed', 'capture'].includes(phase),
  });
  const reviewQuestions = params?.adminPreview ? previewFlags : flagApi.flagged;
  const toggleFlag = useCallback((qNum: number) => {
    if (collectionFrozenRef.current || closedElsewhereRef.current || phase !== 'inprogress') return;
    if (!examRoomRef.current && !nonRoomCanEditRef.current) return;
    if (params?.adminPreview) setPreviewFlags((previous) => {
      const next = new Set(previous);
      if (next.has(qNum)) next.delete(qNum); else next.add(qNum);
      return next;
    });
    else flagApi.toggle(qNum);
  }, [flagApi.toggle, params?.adminPreview, phase]);

  const resumePath = useCallback((input = params) => {
    if (!input) return '';
    return withQuery(`/api/listening/tests/${encodeURIComponent(input.testId)}/attempts/in-progress`, [
      ['sitting_id', input.sittingId], ['class_item', input.classItem],
    ]);
  }, [params]);

  const claimNextRenderer = useCallback(async (attemptId: string) => {
    const claimed: any = await window.api.post(
      `/api/listening/tests/attempts/${encodeURIComponent(attemptId)}/renderer-affinity`,
      { renderer_affinity: 'next' },
    );
    const canonical = String(claimed?.renderer_affinity || '');
    if (!['legacy', 'next'].includes(canonical)) throw new Error('This attempt cannot be displayed.');
    if (canonical !== 'next') {
      if (corePlayerRouteRetired('listening_test', canonical)) {
        reportRetiredCorePlayerAttempt('listening_test', attemptId);
        setRetiredAttempt(true);
        return null;
      }
      window.location.replace(listeningRendererHref(canonical, window.location.search));
      return null;
    }
    return canonical as 'next';
  }, []);

  const boot = useCallback(async () => {
    if (!params) return;
    const ready = await whenGlobalReady(() => !!window.api?.get, 'window.api (Listening test)');
    if (!ready) throw new Error('Unable to connect. Please try again.');
    const readInProgress = async () => {
      const sentAt = Date.now();
      const payload = await window.api.get(resumePath(params));
      const receivedAt = Date.now();
      return { payload, sentAt, receivedAt };
    };
    const [testPayload, resumeSample] = params.adminPreview
      ? [await window.api.get(`/admin/listening/tests/${encodeURIComponent(params.testId)}/player-preview`), null]
      : await Promise.all([
        window.api.get(withQuery(`/api/listening/tests/${encodeURIComponent(params.testId)}`, [
          ['class_item', params.classItem], ['sitting_id', params.sittingId],
        ])),
        readInProgress(),
      ]);
    const normalizedTest = normalizeListeningTest(testPayload);
    const normalizedAttempt = normalizeListeningResume(resumeSample?.payload);
    const other = otherOpenAttempt(resumeSample?.payload);
    if (normalizedAttempt && resumeSample) {
      clockOffsetMsRef.current = clockOffsetMs(
        normalizedAttempt.server_now, resumeSample.sentAt, resumeSample.receivedAt, clockOffsetMsRef.current,
      );
    }
    const firstSection = Number(normalizedTest.sections[0]?.section_num || 1);
    const firstQuestion = Number(listeningQuestions(normalizedTest)[0]?.question?.q_num || 0);
    setTestData(normalizedTest);
    reachedPartRef.current = 0;
    changePracticeLoop({});
    setActiveSection(firstSection);
    setCurrentQuestion(firstQuestion || null);
    if (params.adminPreview) {
      answersRef.current = new Map(); setAnswers(new Map()); setAttempt(null); setResumeAvailable(false);
      setAudioPromptOpen(!isPracticeListeningTest(normalizedTest, { sittingId: params?.sittingId }));
      setPhase('inprogress');
      return null;
    }
    if (normalizedAttempt) {
      const affinity = await claimNextRenderer(normalizedAttempt.attempt_id);
      if (!affinity) return null;
      const ownedAttempt = { ...normalizedAttempt, renderer_affinity: affinity };
      const restored = listeningAnswersFromRows(ownedAttempt.answers);
      replayRef.current = [];
      // FR-009: a guarded attempt always opens in the guard-aware room, flag or not.
      if (ownedAttempt.write_guarded && !examRoom) {
        await stopNonRoomTabGuardRef.current();
        setExamRoom(true);
      }
      // The on-device copy is replayed once, when the write lease is taken
      // (`acquireLease`, on Resume / Start): the canonical answers are read again then.
      answersRef.current = restored;
      setAnswers(new Map(restored));
      setAttempt(ownedAttempt);
      setResumeAvailable(true);
    } else {
      answersRef.current = new Map(); setAnswers(new Map()); setAttempt(null); setResumeAvailable(false);
    }
    setOtherAttempt(other);
    setAdmissionRequired(false);
    setPhase('prestart');
    return { test: normalizedTest, inProgress: normalizedAttempt, other };
  }, [claimNextRenderer, examRoom, params, resumePath, user?.id]);

  const bootWithRecovery = useCallback(async () => {
    setPhase('loading'); setError(''); setErrorLinks(null); setStartNotice(''); setOtherAttempt(null); setAskAgain(0); previousGoneRef.current = null;
    setCambridgeBlocked(false); setRetiredAttempt(false);
    try {
      return await boot();
    }
    catch (caught: any) {
      if (isCambridgeCohortDeniedError(caught)) {
        setTestData(null); setAttempt(null); setResumeAvailable(false); setAdmissionRequired(false); setCambridgeBlocked(true); setPhase('error'); return null;
      }
      if (caught?.status === 409 && caught?.detail?.reason === 'admission_required') {
        setTestData(null); setAttempt(null); setResumeAvailable(false); setAdmissionRequired(true); setPhase('prestart'); return null;
      }
      setError('Không tải được bài Listening. Kiểm tra kết nối và thử lại.'); setPhase('error');
      return null;
    }
  }, [boot]);

  useEffect(() => {
    if (!params || status === 'initial-loading') return;
    if (status === 'signed-out') { window.location.replace('/login'); return; }
    if (status !== 'signed-in' || !user?.id) return;
    const key = `${params.testId}:${params.classItem || ''}:${params.sittingId || ''}:${user.id}`;
    if (bootKeyRef.current === key) return;
    bootKeyRef.current = key;
    clockOffsetMsRef.current = 0;
    void bootWithRecovery();
  }, [bootWithRecovery, params, status, user?.id]);

  // ---- LISTENLEASE-0105: write lease --------------------------------------
  const setDivergenceList = useCallback((next: Divergence[]) => {
    divergencesRef.current = next; setDivergences(next);
  }, []);
  const markLeaseLost = useCallback(() => {
    leaseRef.current.lost = true; leaseRef.current.token = null;
    canWriteRef.current = false;
    audioRef.current?.pause(); setPlaying(false);
    setLeaseLost(true);
  }, []);
  const leaseRequest = useCallback((attemptId: string, suffix = '', body?: unknown, options: Record<string, unknown> = { noRedirect: true }) => window.api.postWith(
    `/api/listening/tests/attempts/${encodeURIComponent(attemptId)}/write-lease${suffix}`, body ?? {}, {}, options,
  ), []);
  const abandonRequest = useCallback((attemptId: string, token: string | null, options: Record<string, unknown> = { noRedirect: true }) => window.api.postWith(
    `/api/listening/tests/attempts/${encodeURIComponent(attemptId)}/abandon`, token ? leaseBody(token) : undefined, {}, options,
  ), []);

  // Takes the lease (404 = a legacy attempt, the old replay applies) and replays
  // what this device holds against the answers the server holds now.
  // `stale()` turns true when the attempt changed or the room closed while a request was in flight:
  // the late answer then touches no state (lease, answers, notice, copy) of the newer attempt.
  const acquireLease = useCallback(async (target: Attempt, restored: AnswerMap, inMemory?: AnswerMap, stale: () => boolean = () => false) => {
    if (!user?.id || params?.adminPreview) return;
    const storage = roomStorage();
    const scope = { surface: 'listening', ownerKey: user.id, attemptKey: target.attempt_id };
    clearForeignLocalCopies(storage, user.id);
    let token: string | null = null; let ttl = 60; let notFound = false;
    try {
      const taken: any = await answerInTime((signal) => leaseRequest(target.attempt_id, '', undefined, { noRedirect: true, signal }));
      if (stale()) throw new LeaseStale();
      token = typeof taken?.lease_token === 'string' ? taken.lease_token : null;
      ttl = Number(taken?.expires_in_seconds) || 60;
    } catch (caught: any) {
      if (caught instanceof LeaseStale) throw caught;
      if (stale()) throw new LeaseStale();
      if (caught?.status !== 404) throw caught;
      notFound = true;
    }
    // FR-004: only a fresh read of exactly this attempt is the canonical answer set.
    // An empty or foreign reply is never replayed against and never deletes the copy.
    const sentAt = Date.now();
    const payload = await answerInTime((signal) => window.api.getWith<any>(resumePath(params), {}, { noRedirect: true, signal }));
    const receivedAt = Date.now();
    if (stale()) throw new LeaseStale();
    const canonical = normalizeListeningResume(payload);
    if (!canonical || canonical.attempt_id !== target.attempt_id) throw new Error('lease-readback-unverified');
    clockOffsetMsRef.current = clockOffsetMs(canonical.server_now, sentAt, receivedAt, clockOffsetMsRef.current);
    // 404 is "legacy" only for an attempt the server never marked guarded.
    if ((notFound || !token) && (target.write_guarded || canonical.write_guarded)) throw new Error('lease-unavailable-for-guarded-attempt');
    const stored = listeningAnswersFromRows(canonical.answers);
    const canonicalStored = listeningStoredValuesFromRows(canonical.answers);
    if (stored.size > 0) { serverHasOneRef.current = true; setNothingSavedVisible(false); }
    const copy: any = readLocalCopy(storage, scope);
    if (!token) {
      // Legacy attempt (FR-001): the unguarded replay of EXAMLISTENT-0070 FR-014.
      leaseRef.current = { guarded: false, token: null, ttl, lost: false };
      setLeaseGuarded(false);
      restored.clear(); for (const [q, value] of stored) restored.set(q, value);
      ackedSeedRef.current = new Map(restored);
      const plan = planLocalCopyReplay(copy, {
        open: true, answers: Object.fromEntries([...restored].map(([q, value]) => [String(q), { value }])),
      });
      if (plan.drop.length) removeAckedFromCopy(storage, { ...scope, entries: plan.drop });
      const resend = plan.resend.filter((entry) => typeof entry.value === 'string') as Array<{ q: string; value: string }>;
      replayRef.current = resend.map(({ q, value }) => ({ q, value, server: restored.get(Number(q)) ?? null }));
      for (const { q, value } of resend) { if (value) restored.set(Number(q), value); else restored.delete(Number(q)); }
      return;
    }
    leaseRef.current = { guarded: true, token, ttl, lost: false };
    // An answer that arrives after the tab lost its lock never opens the fields.
    canWriteRef.current = tabRightRef.current; setLeaseLost(false); setLeaseGuarded(true);
    const pending: Record<string, { value: string; baseValue?: string | null }> = {};
    for (const [q, entry] of Object.entries<any>(copy?.answers || {})) {
      if (typeof entry?.value === 'string') pending[q] = 'baseValue' in entry ? { value: entry.value, baseValue: entry.baseValue } : { value: entry.value };
    }
    if (inMemory) {
      // A key that was saved but is missing from memory is an intentional blank (the
      // learner cleared it; `updateAnswer` drops blank keys), so it is replayed as ''.
      for (const q of new Set<number>([...inMemory.keys(), ...ackedRef.current.keys()])) {
        const value = inMemory.get(q) ?? '';
        const base = ackedRef.current.get(q) ?? null;
        if (value !== (base ?? '')) pending[String(q)] = { value, baseValue: base };
      }
    }
    // An open choice carries the learner's text; after a reload from the server, memory no longer does.
    for (const item of divergencesRef.current) {
      const base = divergenceBaseRef.current.get(item.q);
      pending[String(item.q)] = base === undefined ? { value: item.pending } : { value: item.pending, baseValue: base };
    }
    const plan = planLeaseReplay(pending, canonicalStored);
    if (plan.drop.length) removeAckedFromCopy(storage, { ...scope, entries: plan.drop });
    const shown = new Map(stored);
    for (const item of plan.send) { if (item.value) shown.set(item.q, item.value); else shown.delete(item.q); }
    // Every open choice was compared again just now, so the list starts over.
    let list: Divergence[] = [];
    divergenceBaseRef.current.clear();
    for (const item of plan.diverged) {
      if (item.pending) shown.set(item.q, item.pending); else shown.delete(item.q);
      const entry = pending[String(item.q)];
      divergenceBaseRef.current.set(item.q, entry && 'baseValue' in entry ? (entry.baseValue ?? null) : undefined);
      list = addDivergence(list, item);
    }
    setDivergenceList(list);
    replayRef.current = plan.send.map(({ q, value, base }) => ({ q: String(q), value, server: base ?? null }));
    ackedSeedRef.current = new Map(canonicalStored);
    restored.clear(); for (const [q, value] of shown) restored.set(q, value);
  }, [leaseRequest, params, resumePath, setDivergenceList, user?.id]);

  const clearRoomRetry = useCallback(() => {
    const pending = roomRetryRef.current;
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.online) window.removeEventListener('online', pending.online);
    roomRetryRef.current = {};
  }, []);

  const readAttemptStatus = useCallback(async (attemptId: string): Promise<{ status?: string; signin?: boolean; httpStatus?: number }> => {
    const path = `/api/listening/tests/attempts/${encodeURIComponent(attemptId)}`;
    try {
      if (typeof window.api?.getWith === 'function') {
        return await boundedExamSave((signal: AbortSignal) => window.api.getWith<any>(path, {}, { noRedirect: true, signal }), EXAM_READ_DEADLINE_MS) as any;
      }
      return await boundedExamSave(() => window.api.get<any>(path), EXAM_READ_DEADLINE_MS) as any;
    } catch (caught: any) {
      const httpStatus = Number(caught?.status);
      if (httpStatus === 401) {
        setRoomSession('expired');
        return { status: 'unknown', signin: true, httpStatus: 401 };
      }
      return Number.isFinite(httpStatus) ? { status: 'unknown', httpStatus } : { status: 'unknown' };
    }
  }, []);

  // Every way this tab learns that its attempt is over ends here. The refs move first: the caller
  // may hand this tab the write right in the same tick.
  const applyClosedElsewhere = useCallback((attemptId: string, nextClosed: ClosedElsewhereState) => {
    closedElsewhereRef.current = nextClosed;
    collectionFrozenRef.current = true;
    canWriteRef.current = false;
    coordinatorRef.current?.dispose?.();
    clearRoomRetry();
    // No lease request may follow: one still in flight turns stale, one still scheduled is dropped.
    leaseGenRef.current += 1;
    if (leaseRetryRef.current) { clearTimeout(leaseRetryRef.current); leaseRetryRef.current = null; }
    if (leaseOnlineRef.current) { window.removeEventListener('online', leaseOnlineRef.current); leaseOnlineRef.current = null; }
    leaseRef.current.lost = true; leaseRef.current.token = null;
    if (leaseStateRef.current === 'pending') { moveLease('failed'); leaseReadyRef.current.resolve(); }
    setLeaseLost(false); setLeaseStopped(false);
    audioRef.current?.pause();
    setPlaying(false);
    stopBuffering();
    setAudioPromptOpen(false);
    if (examRoomRef.current && user?.id) {
      clearLocalCopy(roomStorage(), { surface: 'listening', ownerKey: user.id, attemptKey: attemptId });
    }
    setSaveStates(new Map());
    setNothingSavedVisible(false);
    setSubmitBlocked('');
    setRoomNotice('');
    setSubmitOpen(false);
    setClosedElsewhere(nextClosed);
  }, [clearRoomRetry, moveLease, stopBuffering, user?.id]);
  // Closes the page when `truth` says the attempt was submitted or abandoned.
  const closeFromTruth = useCallback((target: Attempt, truth: { status?: string }): boolean => {
    const currentParams = paramsRef.current;
    const sittingId = target.mock_sitting_id || currentParams?.sittingId || null;
    const outcome = listeningSubmitOutcome({
      attemptId: target.attempt_id, sittingId, reply: null, error: { status: 422 }, reread: truth,
    });
    if (outcome.next === 'results') {
      applyClosedElsewhere(target.attempt_id, {
        message: LISTENING_SUBMITTED_ELSEWHERE_MESSAGE,
        resultsHref: sittingId
          ? null
          : listeningReviewHref(target.attempt_id, currentParams?.from || null, { classItem: currentParams?.classItem || null }),
      });
      return true;
    }
    if (outcome.next === 'back') {
      applyClosedElsewhere(target.attempt_id, { message: outcome.message || LISTENING_ABANDONED_MESSAGE, resultsHref: null });
      return true;
    }
    return false;
  }, [applyClosedElsewhere]);
  // Taking the write right or a refused lease: asks the server again every time, because a kept
  // "unknown" would leave "Reload" stuck for good. `left` = another attempt or no page any more.
  const closeIfOver = useCallback(async (isCurrent: () => boolean = () => true): Promise<'closed' | 'open' | 'unknown' | 'left'> => {
    if (closedElsewhereRef.current) return 'closed';
    // The caller's own request may have outlived its attempt already.
    const left = () => !isCurrent() || !attempt || !user?.id || submitOwnerRef.current !== `${user.id}:${attempt.attempt_id}`;
    if (!attempt || left()) return 'left';
    const truth = await readAttemptStatus(attempt.attempt_id);
    if (left()) return 'left';
    if (closedElsewhereRef.current) return 'closed';
    // This tab's own submit (or the mock frame collecting the paper) also ends the attempt.
    if (nonRoomSubmittingRef.current || collectionFrozenRef.current || phaseRef.current !== 'inprogress') return 'unknown';
    if (closeFromTruth(attempt, truth)) return 'closed';
    return truth?.status === 'in_progress' ? 'open' : 'unknown';
  }, [attempt, closeFromTruth, readAttemptStatus, user?.id]);

  // Taking the write right reads the attempt again, on the first opening too. Each re-read has a
  // number: a newer one, or the deadline, makes it stale, and a stale one never changes the page.
  const rereadRef = useRef<{ seq: number; controller: AbortController | null }>({ seq: 0, controller: null });
  const rereadFromServer = useCallback(async (work: (round: { isCurrent: () => boolean; signal: AbortSignal }) => Promise<void>) => {
    rereadRef.current.controller?.abort();
    const controller = new AbortController();
    const seq = rereadRef.current.seq + 1;
    rereadRef.current = { seq, controller };
    const isCurrent = () => rereadRef.current.seq === seq;
    await withDeadline(work({ isCurrent, signal: controller.signal }), {
      // One limit for the answers and, when they are gone, the attempt's status.
      timeoutMs: EXAM_READ_DEADLINE_MS,
      onTimeout: () => { if (isCurrent()) rereadRef.current.seq += 1; controller.abort(); },
    });
  }, []);

  // A renewal that runs out of time is cancelled and its late answer dropped: after the submit
  // the server answers "closed", which must not read as "another tab took the test".
  const renewLease = useCallback(async (deadlineMs = EXAM_READ_DEADLINE_MS) => {
    const lease = leaseRef.current;
    if (!attempt || !lease.guarded || !lease.token || lease.lost) return;
    try {
      const token = lease.token;
      const reply: any = await boundedExamSave((signal: AbortSignal) => leaseRequest(
        attempt.attempt_id, '/renew', { lease_token: token }, { noRedirect: true, signal },
      ), deadlineMs);
      lease.ttl = Number(reply?.expires_in_seconds) || lease.ttl;
    } catch (caught: any) {
      const kind = classifyLeaseError(caught).kind;
      if (kind === 'closed') {
        const now = await closeIfOver();
        if (now !== 'closed' && now !== 'left') markLeaseLost();
      } else if (kind === 'lost') markLeaseLost();
      else if (caught?.status === 401) setRoomSession('expired');
      else if (kind !== 'transient') throw caught;
    }
  }, [attempt, closeIfOver, leaseRequest, markLeaseLost]);

  useEffect(() => {
    if (!attempt || !leaseGuarded || leaseLost || closedElsewhere || phase === 'results' || phase === 'sealed') return undefined;
    const timer = setInterval(() => { void renewLease().catch(() => {}); }, renewIntervalMs(leaseRef.current.ttl));
    return () => clearInterval(timer);
  }, [attempt, closedElsewhere, leaseGuarded, leaseLost, phase, renewLease]);

  const saveAnswer = useCallback(async (qNum: number, value: string, options: { keepalive?: boolean; signal?: AbortSignal }) => {
    if (!attempt) return null;
    const path = `/api/listening/tests/attempts/${encodeURIComponent(attempt.attempt_id)}/answers`;
    const body = { q_num: qNum, user_answer: value };
    return coreOperationRequest({
      accountId: user?.id, method: 'PATCH', path, input: body, slot: String(qNum),
      acknowledged: (reply: any) => reply?.attempt_id === attempt.attempt_id,
    }, (headers: Record<string, string>) => window.api.patchWith(
      path, body, headers, { keepalive: !!options.keepalive, signal: options.signal, noRedirect: true },
    ));
  }, [attempt, user?.id]);

  // EXAMLISTENT-0070 FR-009/FR-014 (flag on only): the same save; its ack
  // branch records the acked value and "Saved at", a 401 opens "Sign in again".
  const saveGuarded = useCallback(async (qNum: number, value: string, options: { keepalive?: boolean; signal?: AbortSignal }) => {
    if (!attempt) return null;
    const path = `/api/listening/tests/attempts/${encodeURIComponent(attempt.attempt_id)}/answers`;
    for (let round = 0; round < 4; round += 1) {
      const lease = leaseRef.current;
      if (lease.lost || !lease.token) throw Object.assign(new Error('lease_lost'), { status: 409, detail: { reason: 'lease_lost' } });
      // A question with an open choice is never sent until the learner chooses (FR-005).
      if (divergencesRef.current.some((item) => item.q === qNum)) throw Object.assign(new Error('answer_conflict'), { status: 409, detail: { reason: 'answer_conflict' } });
      const body = guardedSaveBody({ qNum, value, base: ackedRef.current.get(qNum) ?? null, token: lease.token });
      try {
        return await coreOperationRequest({
          accountId: user?.id, method: 'PATCH', path, input: body, slot: String(qNum),
          acknowledged: (reply: any) => reply?.attempt_id === attempt.attempt_id,
        }, (headers: Record<string, string>) => window.api.patchWith(
          path, body, headers, { keepalive: !!options.keepalive, signal: options.signal, noRedirect: true },
        ));
      } catch (caught: any) {
        const verdict = classifyLeaseError(caught);
        if (verdict.kind === 'expired') { await renewLease(); continue; }
        if (verdict.kind === 'conflict') {
          // Only a blank stored value (null or "") may be overwritten without asking;
          // record the exact blank form the server reported so the retry's base_value matches.
          if (conflictIsHarmless(verdict.stored) && verdict.stored !== body.base_value) {
            if (typeof verdict.stored === 'string') ackedRef.current.set(qNum, verdict.stored);
            else ackedRef.current.delete(qNum);
            continue;
          }
          if (!divergenceBaseRef.current.has(qNum)) divergenceBaseRef.current.set(qNum, body.base_value ?? null);
          // The learner may have typed on while this request was in flight: the choice
          // carries the text the input shows now (a cleared input stays blank), not the request's.
          // updateAnswer() drops the key of a blank input, so a missing key means "cleared".
          const shown = answersRef.current.get(qNum) ?? '';
          setDivergenceList(addDivergence(divergencesRef.current, { q: qNum, stored: verdict.stored ?? null, pending: shown }));
          throw caught;
        }
        if (verdict.kind === 'lost') markLeaseLost();
        throw caught;
      }
    }
    throw Object.assign(new Error('lease_unsettled'), { status: 409, detail: { reason: 'lease_expired' } });
  }, [attempt, markLeaseLost, renewLease, setDivergenceList, user?.id]);

  const saveAnswerInRoom = useCallback((qNum: number, value: string, options: { keepalive?: boolean; signal?: AbortSignal }) => {
    const request = (async () => {
      if (leaseStateRef.current === 'pending') await leaseReadyRef.current.promise;
      // The lease could not be taken (network): a retriable failure, never an unguarded write.
      if (leaseStateRef.current === 'failed') throw new TypeError('write-lease-unavailable');
      return leaseRef.current.guarded ? saveGuarded(qNum, value, options) : saveAnswer(qNum, value, options);
    })();
    if (!request || !attempt) return request;
    return request.then((reply: any) => {
      if (value || leaseRef.current.guarded) ackedRef.current.set(qNum, value); else ackedRef.current.delete(qNum);
      setLastSavedAt(new Date());
      if (user?.id) removeAckedFromCopy(roomStorage(), { surface: 'listening', ownerKey: user.id, attemptKey: attempt.attempt_id, entries: [{ q: qNum, value }] });
      return reply;
    }, (caught: any) => {
      if (caught?.status === 401) setRoomSession('expired');
      throw caught;
    });
  }, [attempt, saveAnswer, saveGuarded, user?.id]);

  useEffect(() => {
    coordinatorRef.current?.dispose?.();
    if (!attempt || phase === 'results' || phase === 'sealed' || closedElsewhere) return undefined;
    let active = true;
    const innerSave = examRoom ? saveAnswerInRoom : saveAnswer;
    let coordinator: ReturnType<typeof createListeningSaveCoordinator> | null = null;
    const handleSave422 = (caught: any): Promise<boolean> => {
      if (closedElsewhereRef.current) return Promise.resolve(true);
      if (saveRereadRef.current?.attemptId === attempt.attempt_id) {
        return saveRereadRef.current.promise;
      }
      const promise = (async () => {
        const truth = await readAttemptStatus(attempt.attempt_id);
        if (!active) return false;
        if (closeFromTruth(attempt, truth)) return true;
        const sittingId = attempt.mock_sitting_id || paramsRef.current?.sittingId || null;
        const rawDetail = caught?.detail ?? caught?.payload?.detail;
        const hasString422Detail = typeof rawDetail === 'string' && rawDetail.trim().length > 0;
        if (Boolean(sittingId) && truth?.httpStatus === 403 && hasString422Detail) {
          applyClosedElsewhere(attempt.attempt_id, {
            message: LISTENING_CLOSED_ELSEWHERE_MESSAGE,
            resultsHref: null,
          });
          return true;
        }
        return false;
      })();
      saveRereadRef.current = { attemptId: attempt.attempt_id, promise };
      return promise;
    };
    const canWriteHere = () => (examRoomRef.current ? canWriteRef.current : nonRoomCanPersistRef.current());
    let signedOut = false;
    const trackedSave = async (qNum: number, value: string, options: { keepalive?: boolean; signal?: AbortSignal }) => {
      if (closedElsewhereRef.current) return null;
      // A tab without the write right sends nothing, and the answer stays unsaved: it is sent when the right comes back.
      if (!examRoomRef.current && !nonRoomCanPersistRef.current()) throw Object.assign(new Error('This tab no longer holds the write right.'), { status: 423 });
      // No lock, no save: the answer stays unsent and goes out once this tab may write again.
      if (examRoomRef.current && !tabRightRef.current) throw new TypeError('tab-not-writer');
      if (triedSaveAtRef.current === null) triedSaveAtRef.current = Date.now();
      try {
        const request = Promise.resolve(innerSave(qNum, value, options));
        savesOnTheWayRef.current.add(request);
        const over = () => { savesOnTheWayRef.current.delete(request); };
        request.then(over, over);
        const reply: any = await request;
        signedOut = false;
        if (!examRoomRef.current) { if (value) ackedRef.current.set(qNum, value); else ackedRef.current.delete(qNum); }
        if (active && !closedElsewhereRef.current) {
          serverHasOneRef.current = true;
          setNothingSavedVisible(false);
        }
        return reply;
      } catch (caught: any) {
        if (Number(caught?.status) === 401) signedOut = true;
        if (active && Number(caught?.status) === 422) {
          await handleSave422(caught);
        }
        throw caught;
      }
    };
    coordinator = createListeningSaveCoordinator({
      save: trackedSave,
      slowRetryMs: SLOW_RETRY_MS,
      canSlowRetry: () => !signedOut && canWriteHere() && !closedElsewhereRef.current && !collectionFrozenRef.current
        && !nonRoomSubmittingRef.current && phaseRef.current === 'inprogress'
        && (!examRoomRef.current || leaseStateRef.current === 'ready')
        // The mock test frame has no tab guard here: while hidden, another tab may hold a newer answer.
        && (!params?.mockEmbed || document.visibilityState === 'visible'),
    });
    coordinator.seed(answersRef.current);
    if (!examRoom && ackedForRef.current !== attempt.attempt_id) {
      ackedForRef.current = attempt.attempt_id;
      ackedRef.current = new Map(answersRef.current);
    }
    if (examRoom && ackedForRef.current !== attempt.attempt_id) {
      // FR-014 `baseValue`: what the server holds for this attempt right now.
      ackedForRef.current = attempt.attempt_id;
      const acked = ackedSeedRef.current ? new Map(ackedSeedRef.current) : new Map(answersRef.current);
      if (!ackedSeedRef.current) {
        for (const { q, server } of replayRef.current) {
          if (typeof server === 'string') acked.set(Number(q), server);
          else acked.delete(Number(q));
        }
      }
      ackedRef.current = acked;
      for (const { q, value } of replayRef.current) coordinator.update(Number(q), value);
      replayRef.current = [];
    }
    if (!examRoom && ackedForRef.current !== attempt.attempt_id) {
      ackedForRef.current = attempt.attempt_id;
      ackedRef.current = new Map(answersRef.current);
    }
    const unsubscribe = coordinator.subscribe((snapshot: SaveMap) => setSaveStates(new Map(snapshot)));
    coordinatorRef.current = coordinator;
    const flushPage = () => { void coordinator.flush({ keepalive: true }); };
    // A hidden tab is still alive: reuse/await the interactive chain instead of
    // duplicating its writes. Only a real pagehide needs the unload keepalive.
    const onVisibility = () => { if (document.visibilityState === 'hidden') void coordinator.flush(); else coordinator.retrySlowNow(); };
    const retryOnline = () => { if (!closedElsewhereRef.current && (examRoomRef.current || nonRoomCanPersistRef.current())) coordinator.retryFailed(); };
    window.addEventListener('pagehide', flushPage);
    window.addEventListener('online', retryOnline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      flushPage(); unsubscribe(); coordinator.dispose();
      window.removeEventListener('pagehide', flushPage);
      window.removeEventListener('online', retryOnline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [attempt?.attempt_id, phase === 'results' || phase === 'sealed', saveAnswer, examRoom, saveAnswerInRoom]);

  const reportNothingSaved = useCallback(() => {
    if (nothingReportedRef.current || !attempt || params?.adminPreview) return;
    nothingReportedRef.current = true;
    try {
      const apiBase = typeof (window.api as any)?.base === 'string' ? (window.api as any).base : '';
      void window.fetch(`${apiBase}/api/error-logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          level: 'error',
          source: 'frontend',
          message: 'MOCK/LISTENING: no answer save has reached the server',
          url: window.location.pathname + window.location.search,
          user_agent: navigator.userAgent,
          extra: {
            attempt_id: attempt.attempt_id,
            answers_held_locally: answersRef.current.size,
            seconds_since_first_try: Math.round((Date.now() - (triedSaveAtRef.current ?? Date.now())) / 1000),
          },
        }),
      }).catch(() => {});
    } catch { /* logging must never interrupt a live exam */ }
  }, [attempt, params?.adminPreview]);

  const resendEverything = useCallback(() => {
    if (closedElsewhereRef.current) return;
    if (!examRoomRef.current && !nonRoomCanEditRef.current) return;
    setRoomNotice('');
    if (examRoom && leaseStateRef.current === 'failed') {
      if (leaseRetryRef.current) { clearTimeout(leaseRetryRef.current); leaseRetryRef.current = null; }
      if (leaseOnlineRef.current) { window.removeEventListener('online', leaseOnlineRef.current); leaseOnlineRef.current = null; }
      leaseFailuresRef.current = 0; setLeaseStopped(false);
      moveLease('pending');
      let resolve: () => void = () => {};
      leaseReadyRef.current = { promise: new Promise<void>((done) => { resolve = done; }), resolve };
      void applyLeaseRef.current(true);
    }
    coordinatorRef.current?.retryFailed?.();
    const pendingSnapshot: Map<number, string> | undefined = coordinatorRef.current?.snapshot?.();
    for (const qNum of [...answersRef.current.keys()].sort((a, b) => a - b)) {
      if (!pendingSnapshot?.has(qNum)) {
        coordinatorRef.current?.update?.(qNum, answersRef.current.get(qNum) ?? '');
      }
    }
  }, [examRoom, moveLease]);

  useEffect(() => {
    if (!attempt || params?.adminPreview || closedElsewhere || !['inprogress', 'submitting'].includes(phase)) {
      setNothingSavedVisible(false);
      return undefined;
    }
    const tick = () => {
      if (closedElsewhereRef.current) return;
      const overdue = isListeningNothingSavedOverdue({
        triedSaveAt: triedSaveAtRef.current,
        serverHasOne: serverHasOneRef.current,
        submitting: phase === 'submitting',
        adminPreview: !!params?.adminPreview,
        now: Date.now(),
      });
      if (!overdue) {
        setNothingSavedVisible(false);
        return;
      }
      reportNothingSaved();
      setNothingSavedVisible(true);
    };
    const timer = setInterval(tick, LISTENING_NOTHING_SAVED_CHECK_MS);
    return () => clearInterval(timer);
  }, [attempt, closedElsewhere, params?.adminPreview, phase, reportNothingSaved]);

  const resolveAudioOffset = useCallback(async (nextAttempt: Attempt, nextTest: ListeningTest | null) => {
    const hook = (window as any).MockHook;
    if (params?.sittingId && typeof hook?.sectionElapsedSeconds === 'function') {
      return mockAudioStartSeconds(await hook.sectionElapsedSeconds('listening'));
    }
    if (nextTest && !isPracticeListeningTest(nextTest, { sittingId: params?.sittingId })) {
      return listeningResumeOffsetSeconds(nextAttempt.started_at, Date.now(), clockOffsetMsRef.current);
    }
    return null;
  }, [params?.sittingId]);

  const attachMockAttempt = useCallback(async (attemptId: string) => {
    if (!params?.sittingId) return;
    // The route-script bridge and React hydrate independently.  Do not expose
    // an attempt until the mock binding exists: otherwise autosaves succeed in
    // the domain table while the sitting is later collected as a blank paper.
    const hookReady = await whenGlobalReady(
      () => typeof (window as any).MockHook?.attach === 'function',
      'window.MockHook.attach (Listening mock)',
    );
    if (!hookReady) throw new Error('Unable to connect Listening to your test session.');
    await (window as any).MockHook.attach('listening', attemptId);
  }, [params?.sittingId]);

  const enterAttempt = useCallback(async (nextAttempt: Attempt, restored: AnswerMap, attach = true, nextTest = testData) => {
    if (nextAttempt.attempt_purpose === 'mock_delivery') {
      if (!nextAttempt.mock_sitting_id || (params?.sittingId && nextAttempt.mock_sitting_id !== params.sittingId)) throw new Error('Unable to confirm your Listening test session.');
    } else if (attach) await attachMockAttempt(nextAttempt.attempt_id);
    const offset = await resolveAudioOffset(nextAttempt, nextTest);
    // FR-003: the lease is taken only once the tab guard has made this tab the writer.
    if (leaseRetryRef.current) { clearTimeout(leaseRetryRef.current); leaseRetryRef.current = null; }
    if (leaseOnlineRef.current) { window.removeEventListener('online', leaseOnlineRef.current); leaseOnlineRef.current = null; }
    leaseFailuresRef.current = 0; leaseGenRef.current += 1; setLeaseStopped(false);
    leaseAgainRef.current = false; setLeaseResuming(false); leaseClosedRef.current = false; setLeaseClosed(false);
    leaseRef.current = { guarded: false, token: null, ttl: 60, lost: false };
    ackedSeedRef.current = null; setLeaseLost(false); setLeaseGuarded(false); setDivergenceList([]);
    if ((examRoom || nextAttempt.write_guarded) && !params?.adminPreview) {
      moveLease('pending');
      leaseReadyRef.current.resolve();
      let resolve: () => void = () => {};
      const promise = new Promise<void>((done) => { resolve = done; });
      leaseReadyRef.current = { promise, resolve };
      if (nextAttempt.write_guarded) {
        await stopNonRoomTabGuardRef.current();
        setExamRoom(true);
      }
    } else moveLease('idle');
    answersRef.current = restored;
    collectionFrozenRef.current = false;
    canWriteRef.current = true;
    closedElsewhereRef.current = null;
    setClosedElsewhere(null);
    saveRereadRef.current = null;
    triedSaveAtRef.current = null;
    nothingReportedRef.current = false;
    // Seed from the resume payload: existing server answers prove the server
    // holds this learner's work so a transient failure later does not raise a false zero-grade alarm.
    serverHasOneRef.current = Array.isArray(nextAttempt.answers) && nextAttempt.answers.length > 0;
    setNothingSavedVisible(false);
    setAnswers(new Map(restored)); setResult(null); setSubmitOpen(false); setSubmitBlocked('');
    setRoomSubmit({ outcome: 'idle', message: null });
    setPlaying(false); setPlaybackStarted(false); audioEndedRef.current = false; setAudioEnded(false); applyAudioError('');
    setCurrentTime(0); setAudioReloadKey((value) => value + 1);
    setAttempt(nextAttempt); setResumeAvailable(false);
    const startOffset = Number.isFinite(offset) ? Math.max(0, Number(offset)) : null;
    lastAudioPositionRef.current = startOffset;
    setResumeOffset(startOffset);
    const firstQuestion = Number(listeningQuestions(nextTest)[0]?.question?.q_num || 0);
    setCurrentQuestion(firstQuestion || null);
    reachedPartRef.current = 0;
    changePracticeLoop({});
    setActiveSection(Number((nextTest?.sections || [])[0]?.section_num || 1));
    // Embedded mock sections still need an explicit user gesture before a
    // browser may start media. Suppressing this prompt leaves full-test audio
    // with no first-play control because the parent runner cannot call play()
    // inside the iframe on the learner's behalf.
    setAudioPromptOpen(!!nextTest && !isPracticeListeningTest(nextTest, { sittingId: params?.sittingId }));
    setPhase('inprogress');
  }, [attachMockAttempt, examRoom, params?.adminPreview, params?.sittingId, resolveAudioOffset, setDivergenceList, testData, moveLease]);

  const stopSampleCheck = useCallback(() => {
    sampleAudioRef.current?.pause();
    setSamplePlaying(false);
  }, []);

  const attachSampleAudio = useCallback((node: HTMLAudioElement | null) => {
    if (node) {
      node.volume = Math.min(1, Math.max(0, volumeRef.current));
      sampleAudioRef.current = node;
      return;
    }
    sampleAudioRef.current?.pause();
    sampleAudioRef.current = null;
  }, []);

  const resume = useCallback(() => {
    if (!attempt) return;
    stopSampleCheck();
    void enterAttempt(attempt, answersRef.current).catch((caught: any) => {
      setError('Không thể tiếp tục bài Listening. Kiểm tra kết nối và thử lại.'); setPhase('error');
    });
  }, [attempt, enterAttempt, stopSampleCheck]);

  // LISTENLEASE-0105 FR-006: the server never starts over a write-guarded attempt; its owner closes
  // it first. An attempt of an assignment or a sitting cannot be closed that way, so it is only resumed.
  const openGuarded = resumeAvailable && attempt?.write_guarded === true;
  const guardedReplaceable = openGuarded && !params?.classItem && !params?.sittingId && !params?.mockEmbed
    && !['assigned_practice', 'mock_delivery'].includes(String(attempt?.attempt_purpose || ''));

  // D-1245: another open attempt at this test, which a start closes or is refused for.
  const planStart = useCallback((other: OtherOpenAttempt | null) => startPlan(other, {
    classItem: params?.classItem, changed: askAgain > 0,
    attemptHref: (classItem) => withQuery('/listening/test/session', [['id', params?.testId || null], ['class_item', classItem]]),
  }), [askAgain, params?.classItem, params?.testId]);
  const plan = useMemo(() => planStart(otherAttempt), [otherAttempt, planStart]);
  const startWarning = startOverWarning(resumeAvailable ? attempt : null, params?.classItem, plan, askAgain > 0);
  // What the start screen shows of the attempt it offers to continue.
  const resumedWork = useMemo(() => (resumeAvailable && attempt
    ? { attempt_id: attempt.attempt_id, answered: answeredRows(attempt.answers) } : null), [attempt, resumeAvailable]);
  const showBlocked = useCallback((message: string, link?: { href: string; label: string }) => {
    const back = { href: params?.classItem ? '/course/assigned' : listeningLibraryHref(params?.from, params?.sittingId), label: '← Back' };
    setError(message); setErrorLinks(link ? [link, back] : [back]); setPhase('error');
  }, [params?.classItem, params?.from, params?.sittingId]);

  // 409 `attempt_guarded`: some open attempt at this test blocks the start. Offer the one this page can
  // resume, else the way to it, else say so. The connection is fine, so no sentence here mentions it.
  const showBlockingAttempt = useCallback(async (stale: () => boolean) => {
    if (!params) return;
    const openAttempt = async (path: string) => {
      try {
        const payload = await boundedRequest((signal) => window.api.getWith(path, {}, { signal }));
        return { attempt: normalizeListeningResume(payload), other: otherOpenAttempt(payload) };
      } catch { return { attempt: null, other: null }; }
    };
    const { attempt: own, other } = await openAttempt(resumePath(params));
    if (stale()) return;
    previousGoneRef.current = null;
    const named = own?.write_guarded ? null : planStart(other);
    if (named?.kind === 'blocked') { showBlocked(named.message, named.link); return; }
    if (own) {
      try { await boot(); return; } catch { if (stale()) return; }
    }
    // The reply did not name it (its read failed, or an older server): look without the assignment.
    const elsewhere = !own && params.classItem ? (await openAttempt(resumePath({ ...params, classItem: null }))).attempt : null;
    if (stale()) return;
    const found = elsewhere ? planStart({
      source: elsewhere.source === 'class' || elsewhere.attempt_purpose === 'assigned_practice' ? 'class' : 'self',
      answered: listeningAnswersFromRows(elsewhere.answers).size, closable: false, class_item: null,
    }) : null;
    if (found?.kind === 'blocked') showBlocked(found.message, found.link);
    else showBlocked('This test is open in another attempt. Finish it first.');
  }, [boot, params, planStart, resumePath, showBlocked]);

  const startFresh = useCallback(async (opts?: { forceFresh?: boolean }) => {
    if (!params) return;
    // One chain at a time for one account; a chain of the previous account, or of a page that is gone, stops by itself.
    if (startingRef.current && startingRef.current.owner === user?.id) return;
    const run = { owner: user?.id };
    startingRef.current = run;
    const stale = () => leaseUnmountedRef.current || startingRef.current !== run || ownerIdRef.current !== run.owner;
    stopSampleCheck();
    setStartNotice(''); setErrorLinks(null); setAskAgain(0);
    setPhase('loading');
    let created = false;
    try {
      if (guardedReplaceable && attempt && user?.id) {
        const outcome = await discardGuardedAttempt({
          takeLease: (signal) => leaseRequest(attempt.attempt_id, '', undefined, { signal }),
          abandon: (token, signal) => abandonRequest(attempt.attempt_id, token, { signal }),
          stale,
        });
        if (outcome === 'stale') return;
        if (outcome === 'submitted') {
          window.location.assign(listeningReviewHref(attempt.attempt_id, params.from));
          return;
        }
        if (outcome !== 'discarded' && outcome !== 'expired') {
          if (outcome === 'not-own') setAttempt({ ...attempt, attempt_purpose: 'assigned_practice' });
          setStartNotice(NEW_ATTEMPT_NOTICES[outcome]); setPhase('prestart');
          return;
        }
        if (outcome === 'discarded') clearLocalCopy(roomStorage(), { surface: 'listening', ownerKey: user.id, attemptKey: attempt.attempt_id });
        previousGoneRef.current = outcome;
        answersRef.current = new Map(); setAnswers(new Map()); setAttempt(null); setResumeAvailable(false);
      }
      // After closing the old attempt no step may hang: the learner has nothing to go back to.
      const limited = <T,>(send: (signal?: AbortSignal) => Promise<T>) => (previousGoneRef.current ? boundedRequest(send) : send());
      const path = withQuery(`/api/listening/tests/${encodeURIComponent(params.testId)}/attempts`, [['class_item', params.classItem]]);
      const body = { renderer_affinity_protocol: 'claim-v1', purpose: params.sittingId || admissionRequired ? 'mock_delivery' : params.classItem ? 'assigned_practice' : 'practice', ...(params.sittingId ? { mock_sitting_id: params.sittingId } : {}),
        ...(params.sittingId || admissionRequired ? {} : { agreed_to_close: agreedToClose(otherAttempt, resumedWork) }) };
      const started: any = await limited((signal) => coreOperationRequest({
        accountId: user?.id, method: 'POST', path, input: body, fresh: opts?.forceFresh === true || resumeAvailable,
        acknowledged: (reply: any) => typeof reply?.attempt_id === 'string' && !!reply.attempt_id,
      }, (headers: Record<string, string>) => (signal ? window.api.postWith(path, body, headers, { signal }) : window.api.postWith(path, body, headers))));
      created = true;
      if (stale()) return;
      const affinity = await limited(() => claimNextRenderer(String(started.attempt_id)));
      if (!affinity || stale()) return;
      const readInProgress = async () => {
        const sentAt = Date.now();
        const payload = await window.api.get(resumePath(params));
        const receivedAt = Date.now();
        return { payload, sentAt, receivedAt };
      };
      const [resumeSample, testPayload] = await limited(() => Promise.all([
        readInProgress(),
        window.api.get(withQuery(`/api/listening/tests/${encodeURIComponent(params.testId)}`, [['class_item', params.classItem], ['sitting_id', params.sittingId]])),
      ]));
      if (stale()) return;
      const canonical = normalizeListeningResume(resumeSample.payload);
      if (!canonical || canonical.attempt_id !== String(started.attempt_id)) throw new Error('Unable to confirm the new attempt.');
      clockOffsetMsRef.current = clockOffsetMs(
        canonical.server_now, resumeSample.sentAt, resumeSample.receivedAt, clockOffsetMsRef.current,
      );
      const confirmedTest = normalizeListeningTest(testPayload);
      setTestData(confirmedTest); setAdmissionRequired(false);
      const ownedAttempt = { ...canonical, renderer_affinity: affinity };
      await enterAttempt(ownedAttempt, listeningAnswersFromRows(canonical.answers), true, confirmedTest);
      previousGoneRef.current = null;
    } catch (caught: any) {
      if (stale()) return;
      if (caught?.status === 409 && caught?.detail?.reason === 'attempt_guarded') { await showBlockingAttempt(stale); return; }
      if (refusedStart(caught, null)) {
        try {
          const live = await boot();
          if (stale()) return;
          previousGoneRef.current = null;
          const more = refusedStart(caught, live?.inProgress?.attempt_id)?.other;
          if (more) setOtherAttempt(more);
          setAskAgain(1);
          return;
        } catch { if (stale()) return; /* the error screen below reads the server again on Retry */ }
      }
      // Past the deadline of the class item: a plain sentence of the server's. Every other 409 carries an object.
      if (params.classItem && caught?.status === 409 && typeof caught.detail === 'string' && caught.detail.trim()) {
        setError(caught.detail); setErrorLinks([{ href: '/course/assigned', label: '← Về Bài được giao' }]); setPhase('error');
        return;
      }
      if (previousGoneRef.current) { setStartNotice(NEW_ATTEMPT_NOTICES[previousGoneRef.current]); setPhase('prestart'); return; }
      setError(startErrorMessage(created ? null : caught, params.classItem, 'Không thể bắt đầu bài Listening. Kiểm tra kết nối và thử lại.'));
      setPhase('error');
    } finally {
      if (startingRef.current === run) startingRef.current = null;
    }
  }, [abandonRequest, admissionRequired, attempt, boot, claimNextRenderer, enterAttempt, guardedReplaceable, leaseRequest, otherAttempt, params, resumePath, resumeAvailable, resumedWork, showBlockingAttempt, stopSampleCheck, user?.id]);

  const startFreshIfAllowed = useCallback((opts?: { forceFresh?: boolean }) => {
    if (isFullListeningEntry && !allowNarrowSectionEntry) return Promise.resolve();
    // Before anything is closed: the server would refuse this start.
    if (plan?.kind === 'blocked') { stopSampleCheck(); showBlocked(plan.message, plan.link); return Promise.resolve(); }
    return startFresh(opts);
  }, [allowNarrowSectionEntry, isFullListeningEntry, plan, showBlocked, startFresh, stopSampleCheck]);

  // The old page asks with the browser's own box; the room has a box of its own.
  const askThenStart = (onlyIfAsked = false) => {
    const question = plan?.kind === 'blocked' ? ''
      : resumeAvailable ? `Your current attempt will be discarded and replaced. ${startWarning ? `${startWarning} ` : ''}Start a new attempt?`
        : plan ? `${plan.body} ${plan.title}` : '';
    if (question ? window.confirm(question) : !onlyIfAsked) void startFreshIfAllowed();
  };
  const askThenStartRef = useRef(askThenStart);
  askThenStartRef.current = askThenStart;
  useEffect(() => { if (askAgain && !examRoom) askThenStartRef.current(true); }, [askAgain, examRoom]);

  const retryFromResult = useCallback(async () => {
    const loaded = await bootWithRecovery();
    const loadedFull = Boolean(
      !params?.classItem
      && !params?.adminPreview
      && loaded?.test
      && !isPracticeListeningTest(loaded.test, { sittingId: params?.sittingId })
      && String(loaded.test.test_type || 'full') === 'full',
    );
    // An attempt opened meanwhile somewhere else: stay on the start screen, which asks.
    if (loaded && !loaded.inProgress && !planStart(loaded.other) && (!loadedFull || allowNarrowSectionEntry)) await startFresh();
  }, [allowNarrowSectionEntry, bootWithRecovery, params?.adminPreview, params?.classItem, params?.sittingId, planStart, startFresh]);

  useEffect(() => {
    if (phase !== 'prestart' || !params?.mockEmbed || autoEnteredMockRef.current) return;
    if (isFullListeningEntry && !resumeAvailable && !mockSectionPermitted && (phoneGate.decision !== 'allowed' || mockSectionChecking)) return;
    autoEnteredMockRef.current = true;
    if (resumeAvailable) resume(); else void startFreshIfAllowed();
  }, [isFullListeningEntry, mockSectionChecking, mockSectionPermitted, params?.mockEmbed, phase, phoneGate.decision, resume, resumeAvailable, startFreshIfAllowed]);

  // Work that is not saved although the coordinator may look clean (FR-005/FR-006).
  const leaseBlockers = useCallback(() => divergencesRef.current.length
    + (leaseRef.current.lost ? 1 : 0)
    + (leaseStateRef.current === 'pending' || leaseStateRef.current === 'failed' ? 1 : 0), []);

  // One gate for every way out (submit, its retries, abandon): while the lease and the canonical
  // read-back are unsettled the recovered on-device answers have not been compared or replayed,
  // so the coordinator may look empty and a finish would drop them with the local copy.
  const leaseUnsettled = useCallback(() => leaseStateRef.current === 'pending' || leaseStateRef.current === 'failed', []);

  const updateAnswer = useCallback((qNum: number, value: string) => {
    if (collectionFrozenRef.current) return;
    if (closedElsewhereRef.current) return;
    if (!examRoomRef.current && !nonRoomCanEditRef.current) return;
    // FR-004: no edit before the write lease and the canonical read-back are settled.
    if (leaseStateRef.current === 'pending' || leaseStateRef.current === 'failed') return;
    const next = new Map(answersRef.current);
    if (value) next.set(qNum, value); else next.delete(qNum);
    answersRef.current = next; setAnswers(next); setCurrentQuestion(qNum); setSubmitBlocked('');
    // An open choice follows the learner's newest text (blank included); nothing is sent until they choose.
    if (divergencesRef.current.some((item) => item.q === qNum)) {
      setDivergenceList(divergencesRef.current.map((item) => (item.q === qNum ? { ...item, pending: value } : item)));
      return;
    }
    coordinatorRef.current?.update(qNum, value);
  }, [setDivergenceList]);

  const submit = useCallback(async () => {
    if (!attempt || closedElsewhereRef.current || ['submitting', 'results', 'sealed'].includes(phase)) return;
    if (!examRoomRef.current && !nonRoomCanSubmitRef.current()) {
      setSubmitOpen(false);
      return;
    }
    nonRoomSubmittingRef.current = true;
    const owner = submitOwnerRef.current;
    const path = `/api/listening/tests/attempts/${encodeURIComponent(attempt.attempt_id)}/submit`;
    const acknowledged = (reply: any) => reply?.attempt_id === attempt.attempt_id || (reply?.received === true && reply?.sealed === true);
    // This endpoint reads saved answers and has no body. Include the local
    // answer snapshot in the hint identity so edited work is not a retry of
    // the earlier submit. The server still verifies canonical ownership/input.
    const sendSubmit = () => coreOperationRequest({
      accountId: user?.id, method: 'POST', path,
      input: [...answersRef.current].sort(([a], [b]) => a - b),
      acknowledged,
    }, (headers: Record<string, string>) => boundedExamSave(
      (signal: AbortSignal) => window.api.postWith(path, {}, headers, { signal }), EXAM_SUBMIT_DEADLINE_MS,
    ));
    const showSubmitted = (response: any) => {
      reportBuffering();
      audioRef.current?.pause();
      const hook = (window as any).MockHook;
      if (hook?.isSealedResponse?.(response)) {
        setPhase('sealed');
        if (!params?.mockEmbed) hook.showSealedAndReturn('listening');
        return;
      }
      if (response?.post_test_capture_required) {
        setResult(response); setPhase('capture'); return;
      }
      setResult(response); setPhase('results');
    };
    // The server may have taken a submit whose reply was lost: read the attempt once before
    // calling it a failure. True = handled here, or the page moved on to another attempt/account.
    const recoverSubmit = async (caught: any): Promise<boolean> => {
      const truth = await readAttemptStatus(attempt.attempt_id);
      if (submitOwnerRef.current !== owner) return true;
      if (truth?.status === 'submitted') {
        reportBuffering();
        audioRef.current?.pause();
        // `replace`: Back must not return to a page still showing "submitting".
        window.location.replace(listeningReviewHref(attempt.attempt_id, params?.from || null, { classItem: params?.classItem || null }));
        return true;
      }
      // A sealed mock answers 403 to every read, submitted or not. The same POST returns its
      // receipt, so send it once more, but only when the first outcome is unknown.
      const inMock = Boolean(attempt.mock_sitting_id || params?.sittingId);
      if (!inMock || truth?.httpStatus !== 403 || !submitOutcomeUnknown(caught)) return false;
      if (!examRoomRef.current && !nonRoomCanSubmitRef.current()) return false;
      try {
        const response = await sendSubmit();
        if (submitOwnerRef.current !== owner) return true;
        if (!acknowledged(response)) return false;
        showSubmitted(response);
        return true;
      } catch {
        return submitOwnerRef.current !== owner;
      }
    };
    try {
      setSubmitOpen(false); setSubmitBlocked(''); setPhase('submitting');
      const [clean] = await Promise.all([coordinatorRef.current?.flush?.(), flagApi.flush()]);
      if (!clean) {
        setPhase('inprogress');
        setSubmitBlocked('Some answers have not been saved. Check your connection, select “Retry”, then submit again to avoid losing answers.');
        return;
      }
      if (!examRoomRef.current && !nonRoomCanSubmitRef.current()) {
        setPhase('inprogress');
        return;
      }
      try {
        if (testData?.skill_drill_homework) {
          audioRef.current?.pause();
          await boundedExamFlush([drillPlayback.current()], EXAM_PRE_SUBMIT_DEADLINE_MS);
        }
        showSubmitted(await sendSubmit());
      } catch (caught: any) {
        if (await recoverSubmit(caught)) return;
        setError('Không thể nộp bài Listening. Kiểm tra kết nối và thử lại.'); setPhase('error');
      }
    } finally {
      nonRoomSubmittingRef.current = false;
    }
  }, [attempt, drillPlayback, flagApi.flush, params?.classItem, params?.from, params?.mockEmbed, params?.sittingId, phase, readAttemptStatus, reportBuffering, testData?.skill_drill_homework, user?.id]);

  useEffect(() => {
    if (!params?.mockEmbed) return undefined;
    const handler = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin
          || event.source !== window.parent
          || event.data?.type !== 'mock-flush') return;
      // `stay`: the learner only opened "Leave test" and may close it again, so
      // the answers are saved and the paper stays open.
      const stay = event.data?.stay === true;
      // An open choice, a lost lease or an unsettled lease is unsaved work: report it and stay editable.
      const blocked = leaseBlockers();
      if (blocked > 0) {
        (event.source as WindowProxy | null)?.postMessage(
          { type: 'mock-flushed', section: 'listening', unsaved: blocked, leaseToken: leaseRef.current.token, ...(stay ? { stay } : {}) },
          window.location.origin,
        );
        return;
      }
      if (!stay) {
        collectionFrozenRef.current = true;
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        document.body.inert = true;
      }
      let clean = false;
      try { clean = !!await flushForRoom(event.data?.resend === true); } catch {}
      // The flush itself may have opened a choice or lost the lease: re-check, and give the
      // page back so the learner can choose or take the lease again (FR-005).
      const after = leaseBlockers();
      if (after > 0) {
        if (!stay) { collectionFrozenRef.current = false; document.body.inert = false; }
        (event.source as WindowProxy | null)?.postMessage(
          { type: 'mock-flushed', section: 'listening', unsaved: Math.max(1, after + (clean ? 0 : (coordinatorRef.current?.snapshot?.().size ?? 0))), leaseToken: leaseRef.current.token, ...(stay ? { stay } : {}) },
          window.location.origin,
        );
        return;
      }
      const unsaved = clean
        ? 0
        : (coordinatorRef.current?.snapshot?.().size ?? saveStates.size);
      if (event.source) {
        (event.source as WindowProxy).postMessage(
          { type: 'mock-flushed', section: 'listening', unsaved, leaseToken: leaseRef.current.token, ...(stay ? { stay } : {}) },
          window.location.origin,
        );
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [flushForRoom, leaseBlockers, params?.mockEmbed, saveStates.size]);

  const practice = !!testData && isPracticeListeningTest(testData, { sittingId: params?.sittingId });
  // 522: only a loaded practice paper in the exam room may play at another speed; anything else is 1×.
  const speedAllowed = examRoom && !!testData && listeningAudioPolicy(testData, { sittingId: params?.sittingId }) === 'practice';
  useLayoutEffect(() => {
    const speed = speedAllowed ? readListeningSpeed(user?.id) : 1;
    practiceSpeedRef.current = speed; setPracticeSpeed(speed);
    applyListeningSpeed(audioRef.current, speed);
  }, [speedAllowed, testData?.id, user?.id]);
  bufferContextRef.current = {
    attemptId: attempt?.attempt_id ?? null,
    mode: testData && listeningAudioPolicy(testData, { sittingId: params?.sittingId }) === 'practice' ? 'practice' : 'exam',
    preview: !!params?.adminPreview,
    active: phase === 'inprogress' || phase === 'submitting',
  };
  // Each attempt has its own totals: a resumed attempt continues them, a new one starts from zero.
  useEffect(() => { bufferStatsRef.current = loadListeningBufferStats(attempt?.attempt_id); }, [attempt?.attempt_id]);
  useEffect(() => {
    const onPageHide = () => { if (bufferContextRef.current.active) reportBuffering('partial'); };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [reportBuffering]);
  const startAudio = useCallback(async () => {
    const audio = audioRef.current;
    if (!examRoomRef.current && !nonRoomCanEditRef.current) {
      audio?.pause();
      setPlaying(false);
      return;
    }
    if (!audio || closedElsewhereRef.current || (!practice && (playing || audio.ended || audioEnded))) return;
    const alreadyStarted = playbackStarted;
    const startsOver = practice && audio.ended; // Play after the end starts from 0:00.
    const sessionToken = audioSessionTokenRef.current;
    if (!bufferStatsRef.current.startCaptured) {
      bufferStatsRef.current.startCaptured = true;
      bufferStatsRef.current.bufferedPctAtStart = bufferedPercent(audio);
    }
    try {
      if (!speedAllowed) applyListeningSpeed(audio, 1);
      await audio.play();
      if (sessionToken !== audioSessionTokenRef.current) return;
      if (startsOver) { reachedPartRef.current = 0; setCurrentTime(audio.currentTime); }
      setPlaying(true); setPlaybackStarted(true); audioEndedRef.current = false; setAudioEnded(false);
      setAudioPromptOpen(false); applyAudioError('');
    }
    catch {
      // A reload replaced the tag while this Play was still waiting for sound.
      if (sessionToken !== audioSessionTokenRef.current) return;
      setPlaying(false);
      setAudioPromptOpen(false);
      applyAudioError(examRoomRef.current ? roomAudioError('play', { online: navigator.onLine, started: alreadyStarted, timedByMock }) : navigator.onLine
        ? `Audio could not start. Reload the audio and select Play.${timedByMock ? ' The test timer continues.' : ''}`
        : 'You are offline and audio could not start. Keep this tab open; audio will reload when the connection returns.');
      // A rejected first play may be retried. A rejected RESUME must retain the
      // single-shot latch so it can never become a restart-from-zero affordance.
      if (!practice && !alreadyStarted) setPlaybackStarted(false);
    }
  }, [audioEnded, playbackStarted, playing, practice, speedAllowed, timedByMock]);
  /** Practice only: after a seek back, the recording opens the Parts it reaches again. */
  const seekPracticeAudio = useCallback((seconds: number) => {
    reachedPartRef.current = Math.min(reachedPartRef.current, partAtTime(testData?.cue_points, seconds));
    if (audioRef.current) audioRef.current.currentTime = seconds;
    setCurrentTime(seconds);
  }, [testData?.cue_points]);

  const toggleAudio = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!examRoomRef.current && !nonRoomCanEditRef.current) {
      audio.pause();
      setPlaying(false);
      return;
    }
    if (audio.paused) void startAudio(); else { audio.pause(); setPlaying(false); }
  }, [startAudio]);

  const toggleSampleAudio = useCallback(async () => {
    const sample = sampleAudioRef.current;
    if (!sample) return;
    if (!sample.paused || samplePlaying) {
      sample.pause();
      setSamplePlaying(false);
      return;
    }
    sample.volume = Math.min(1, Math.max(0, volume));
    setSampleError('');
    try {
      await sample.play();
      setSamplePlaying(true);
    } catch (caught: any) {
      setSamplePlaying(false);
      if (caught?.name !== 'AbortError') {
        setSampleError('Could not play the sound-check sample. Check your device audio and try again.');
      }
    }
  }, [samplePlaying, volume]);

  const retryAudio = useCallback(async () => {
    if (!params || (!attempt && !params.adminPreview) || audioRetrying) return;
    if (!examRoomRef.current && !nonRoomCanEditRef.current) return;
    // A stalled tag is not stopped here: if it plays on during the reads below, nothing is lost and
    // there is nothing left to reload.
    const stalled = stallRef.current !== null;
    const resumes = audioResumesRef.current;
    const playedOn = () => stalled && resumes !== audioResumesRef.current;
    setAudioRetrying(true);
    try {
      // The exam clock runs meanwhile: a silent server must not hold the button for a minute.
      const path = params.adminPreview
        ? `/admin/listening/tests/${encodeURIComponent(params.testId)}/player-preview`
        : withQuery(`/api/listening/tests/${encodeURIComponent(params.testId)}`, [
          ['class_item', params.classItem], ['sitting_id', params.sittingId],
        ]);
      const refreshed = normalizeListeningTest(await boundedExamSave(
        (signal: AbortSignal) => window.api.getWith(path, {}, { signal }), EXAM_READ_DEADLINE_MS,
      ));
      if (playedOn()) return;
      const audio = audioRef.current;
      const heard = lastAudioPositionRef.current;
      // Exam audio only moves forward, so a tag that fell back to 0 loses to the
      // position already reached. Practice audio can be rewound: trust the tag.
      const mediaOffset = audio && audio.readyState >= 1
        ? (practice ? audio.currentTime : Math.max(audio.currentTime, heard ?? 0))
        : heard;
      const offset = params.adminPreview ? 0 : params.sittingId || mediaOffset == null
        ? await boundedExamSave(() => resolveAudioOffset(attempt!, refreshed), EXAM_READ_DEADLINE_MS)
        : Math.max(0, mediaOffset);
      if (playedOn()) return;
      // Before pause(): it rejects a Play that is still waiting for sound.
      audioSessionTokenRef.current += 1;
      audioRef.current?.pause();
      setPlaying(false);
      setPlaybackStarted(false);
      audioEndedRef.current = false;
      setAudioEnded(false);
      const nextOffset = Number.isFinite(offset) ? Math.max(0, Number(offset)) : null;
      lastAudioPositionRef.current = nextOffset;
      setResumeOffset(nextOffset);
      setTestData(refreshed);
      setAudioReloadKey((value) => value + 1);
      applyAudioError('');
      setAudioPromptOpen(!isPracticeListeningTest(refreshed, { sittingId: params?.sittingId }));
    } catch (caught: any) {
      if (playedOn() || (stalled && !audioErrorRef.current)) return;
      const stall = stallRef.current;
      applyAudioError(examRoomRef.current
        ? roomAudioError('reload', { online: navigator.onLine, started: playbackStarted, timedByMock })
        : 'Unable to reload audio. Check your connection and try again.');
      stallRef.current = stall; // The tag is still loading, so the audio may still play on.
    } finally {
      if (!playedOn()) setAudioRetrying(false);
    }
  }, [attempt, audioRetrying, params, playbackStarted, practice, resolveAudioOffset, timedByMock]);

  const retryAudioRef = useRef(retryAudio);
  retryAudioRef.current = retryAudio;
  useEffect(() => {
    if (!audioError) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const online = () => {
      if (!stallRef.current) { void retryAudioRef.current(); return; }
      // Stalled audio may come back with the connection, and then nothing is missed.
      timer ??= setTimeout(() => { timer = null; void retryAudioRef.current(); }, STALL_ONLINE_WAIT_MS);
    };
    window.addEventListener('online', online);
    return () => { window.removeEventListener('online', online); if (timer !== null) clearTimeout(timer); };
  }, [audioError]);

  /** EXAM-IMAGE-LOAD-FAIL-1: a fresh address for one picture. A plain read of the paper; only the address is used. */
  const attemptId = attempt?.attempt_id || null;
  const attemptSittingId = attempt?.mock_sitting_id || params?.sittingId || null;
  const refreshImage = useCallback(async (qNum?: number): Promise<string | null> => {
    if (!params || !qNum) return null;
    const path = params.adminPreview
      ? `/admin/listening/tests/${encodeURIComponent(params.testId)}/player-preview`
      : withQuery(`/api/listening/tests/${encodeURIComponent(params.testId)}`, [
        ['class_item', params.classItem], ['sitting_id', attemptSittingId], ['attempt_id', attemptId],
      ]);
    const fresh = normalizeListeningTest(await boundedExamSave(
      (signal: AbortSignal) => window.api.getWith(path, {}, { noRedirect: true, signal }), EXAM_READ_DEADLINE_MS,
    ));
    const row = listeningQuestions(fresh).find((entry: any) => Number(entry.question?.q_num) === qNum);
    return row ? listeningPicture(row.exercise?.payload) || null : null;
  }, [attemptId, attemptSittingId, params]);
  const imageRoom = { refresh: refreshImage, closed: phase !== 'inprogress' || Boolean(closedElsewhere) };
  const paperTitle = params?.adminPreview ? testData?.title || 'Listening Test' : learnerPaperTitle(testData?.title, 'Listening Test');
  const imageScope = `${user?.id || ''}:${attemptId || ''}`;

  const allQuestions = useMemo(() => listeningQuestions(testData), [testData]);
  const mockQuestionNumbers = useMemo(
    () => allQuestions.map((row: any) => Number(row.question.q_num)),
    [allQuestions],
  );
  useMockEmbedAnswers({
    enabled: Boolean(params?.mockEmbed),
    section: 'listening',
    active: ['inprogress', 'submitting'].includes(phase),
    questionNumbers: mockQuestionNumbers,
    answers,
  });
  const total = allQuestions.length;
  const sections = testData?.sections || [];
  const unsavedFailed = [...saveStates.values()].filter((state) => state === 'failed').length;
  // One message at a time in the bar: answers that are not saved, then review marks that are not, then a save still running.
  const marksFailed = reviewFlagsFailed(flagApi);
  const unsavedRetrying = [...saveStates.values()].filter((state) => state === 'retrying').length;
  const unsavedPending = [...saveStates.values()].filter((state) => state === 'pending').length;
  const backHref = params?.adminPreview ? '/admin/mock-exams#test-library' : listeningLibraryHref(params?.from, params?.sittingId);
  // D-330: the normal surface asks before the tab closes or the page changes
  // while answers are still unsaved. The exam room keeps its own shell guard;
  // submitting, results and sealed never ask, because the attempt is finished.
  useUnsavedAnswersLeaveGuard(
    !examRoom && !params?.adminPreview && !closedElsewhere && phase === 'inprogress'
    && unsavedPending + unsavedRetrying + unsavedFailed > 0,
  );

  // Only the ordinary palette's number, Next and Previous buttons pass `focusMode`.
  // Part labels, audio moving to the next Part and the exam room only scroll.
  const jumpToQuestion = useCallback((qNum: number, focusMode?: 'any' | 'text' | null) => {
    const target = allQuestions.find(({ question }: any) => Number(question.q_num) === qNum);
    if (!target) return;
    setCurrentQuestion(qNum);
    setActiveSection(Number(target.sectionNum));
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const targetElement = document.getElementById(`q-${qNum}`) || document.querySelector<HTMLElement>(`[data-q-group~="${qNum}"]`);
      targetElement?.scrollIntoView({ block: 'center' });
      jumpFocusRef.current = true;
      try { focusQuestionControl(questionFrame(qNum), qNum, focusMode); } finally { jumpFocusRef.current = false; }
    }));
  }, [allQuestions]);

  const moveQuestion = useCallback((direction: -1 | 1, focusMode?: 'any' | 'text' | null) => {
    if (!allQuestions.length) return;
    const index = Math.max(0, allQuestions.findIndex(({ question }: any) => Number(question.q_num) === currentQuestion));
    const target = allQuestions[Math.min(allQuestions.length - 1, Math.max(0, index + direction))];
    if (target) jumpToQuestion(Number(target.question.q_num), focusMode);
  }, [allQuestions, currentQuestion, jumpToQuestion]);

  useEffect(() => {
    const active = document.querySelector<HTMLElement>('.listening-next-palette [aria-current="step"]');
    const strip = active?.parentElement;
    if (!active || !strip) return;
    const button = active.getBoundingClientRect();
    const viewport = strip.getBoundingClientRect();
    if (button.left < viewport.left + 4) strip.scrollLeft -= viewport.left + 4 - button.left;
    else if (button.right > viewport.right - 4) strip.scrollLeft += button.right - viewport.right + 4;
  }, [currentQuestion, activeSection, phase]);

  useEffect(() => {
    if (saveStates.size === 0) setSubmitBlocked('');
  }, [saveStates.size]);

  useEffect(() => {
    if (!testData?.cue_points?.length) return;
    const nextSection = partAtTime(testData.cue_points, currentTime);
    if (nextSection <= reachedPartRef.current) return;
    reachedPartRef.current = nextSection;
    if (nextSection > activeSection) {
      setActiveSection(nextSection);
      const firstQuestion = allQuestions.find(({ sectionNum }: any) => Number(sectionNum) === nextSection);
      const qNum = Number(firstQuestion?.question?.q_num || 0);
      if (qNum) setCurrentQuestion(qNum);
    }
  }, [activeSection, allQuestions, currentTime, testData?.cue_points]);

  useEffect(() => {
    const testing = ['inprogress', 'submitting'].includes(phase);
    document.body.classList.toggle('listening-next-testing', testing);
    return () => document.body.classList.remove('listening-next-testing');
  }, [phase]);

  // ---- EXAMLISTENT-0070 exam room (flag on only) ------------------------
  const roomScope = useMemo(() => (attempt && user?.id
    ? { surface: 'listening', ownerKey: user.id, attemptKey: attempt.attempt_id } : null), [attempt, user?.id]);
  const submitGeneration = useRef(0);
  useLayoutEffect(() => () => {
    submitGeneration.current += 1;
    clearRoomRetry();
  }, [attempt?.attempt_id, user?.id, status, clearRoomRetry]);

  const finishRoomSubmit = useCallback((response: any, sealed = false) => {
    audioRef.current?.pause();
    if (roomScope) clearLocalCopy(roomStorage(), roomScope);
    const hook = (window as any).MockHook;
    if (sealed) {
      setPhase('sealed');
      if (!params?.mockEmbed) hook?.showSealedAndReturn?.('listening');
      return;
    }
    if (response?.post_test_capture_required) { setResult(response); setPhase('capture'); return; }
    if (response && typeof response === 'object' && response.attempt_id) { setResult(response); setPhase('results'); return; }
    // Confirmed by the re-read only: the result lives on the review page.
    if (attempt) window.location.assign(listeningReviewHref(attempt.attempt_id, params?.from || null, { classItem: params?.classItem || null }));
  }, [attempt, params?.classItem, params?.from, params?.mockEmbed, roomScope]);

  // FR-010: one submit, then the re-read and the automatic retries the pure
  // `listeningSubmitOutcome` asks for; never the full-page error.
  const runRoomSubmit = useCallback(async (autoRetries: number): Promise<void> => {
    if (!attempt) return;
    if (leaseUnsettled()) {
      setSubmitBlocked(LEASE_UNSETTLED_MESSAGE); setRoomSubmit({ outcome: 'idle', message: null }); setPhase('inprogress'); return;
    }
    clearRoomRetry();
    const generation = submitGeneration.current;
    const sittingId = attempt.mock_sitting_id || params?.sittingId;
    const id = encodeURIComponent(attempt.attempt_id);
    const path = `/api/listening/tests/attempts/${id}/submit`;
    setRoomSubmit({ outcome: 'submitting', message: null });
    let reply: any = null;
    let error: any = null;
    try {
      reply = await coreOperationRequest({
        accountId: user?.id, method: 'POST', path,
        input: [...answersRef.current].sort(([a], [b]) => a - b),
        acknowledged: (r: any) => listeningSubmitOutcome({ attemptId: attempt.attempt_id, sittingId, reply: r }).next === 'results',
      }, (headers: Record<string, string>) => boundedExamSave(
        (signal: AbortSignal) => window.api.postWith(path, leaseBody(leaseRef.current.token), headers, { noRedirect: true, signal }), EXAM_SUBMIT_DEADLINE_MS,
      ));
      reportBuffering();
    } catch (caught) { error = caught; }
    if (generation !== submitGeneration.current) return;
    // FR-006: another tab holds the write lease; this tab only reads now.
    if (error && classifyLeaseError(error).kind === 'lost') {
      markLeaseLost(); setRoomSubmit({ outcome: 'idle', message: null }); setPhase('inprogress'); return;
    }
    const online = typeof navigator === 'undefined' ? true : navigator.onLine;
    let state = listeningSubmitOutcome({ attemptId: attempt.attempt_id, sittingId, reply, error, autoRetries, online });
    const reread = () => readAttemptStatus(attempt.attempt_id);
    if (state.next === 'reread') state = listeningSubmitOutcome({ attemptId: attempt.attempt_id, sittingId, reply, error, autoRetries, online, reread: await reread() });
    if (generation !== submitGeneration.current) return;
    if (error?.status === 401) setRoomSession('expired');
    if (state.next === 'results') { setRoomSubmit({ outcome: 'confirmed', message: null }); finishRoomSubmit(reply, state.sealed); return; }
    if (state.next === 'resubmit') { setRoomSubmit({ outcome: 'idle', message: null }); setPhase('inprogress'); return; }
    if (state.next === 'back') {
      audioRef.current?.pause();
      if (state.clearLocalCopy && roomScope) clearLocalCopy(roomStorage(), roomScope);
      setRoomSubmit({ outcome: state.outcome as ListeningRoomSubmit['outcome'], message: state.message });
      return;
    }
    setRoomSubmit({ outcome: state.outcome as ListeningRoomSubmit['outcome'], message: state.message });
    if (state.next !== 'retry') return;
    // `used` counts the automatic tries spent so far; each scheduled check
    // re-reads the attempt first.
    const schedule = (used: number, waitFor: string | null) => {
      const again = async () => {
        if (generation !== submitGeneration.current) return;
        clearRoomRetry();
        // A sealed mock rejects result reads even after a successful submit.
        // Replay the same POST so the server returns its opaque receipt.
        if (sittingId) { void runRoomSubmit(used + 1); return; }
        const truth: any = await reread();
        if (generation !== submitGeneration.current) return;
        if (truth?.status === 'in_progress') { void runRoomSubmit(used + 1); return; }
        const nowOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
        const checked = listeningSubmitOutcome({ attemptId: attempt.attempt_id, reply: null, error: { status: 409 }, autoRetries: used + 1, online: nowOnline, reread: truth });
        if (checked.next === 'retry') {
          // The re-read failed (CR #2557 F4): try again while the budget lasts.
          setRoomSubmit({ outcome: checked.outcome as ListeningRoomSubmit['outcome'], message: null });
          schedule(used + 1, checked.waitFor);
          return;
        }
        if (checked.next === 'results') { setRoomSubmit({ outcome: 'confirmed', message: null }); finishRoomSubmit(null); return; }
        if (checked.next === 'back') {
          if (checked.clearLocalCopy && roomScope) clearLocalCopy(roomStorage(), roomScope);
          setRoomSubmit({ outcome: checked.outcome as ListeningRoomSubmit['outcome'], message: checked.message });
          return;
        }
        setRoomSubmit({ outcome: 'unconfirmed_manual', message: null });
      };
      if (waitFor === 'online') {
        const onOnline = () => { void again(); };
        roomRetryRef.current = { online: onOnline };
        window.addEventListener('online', onOnline, { once: true });
      } else {
        roomRetryRef.current = { timer: setTimeout(() => { void again(); }, 2000 * (used + 1)) };
      }
    };
    schedule(autoRetries, state.waitFor);
  }, [attempt, clearRoomRetry, finishRoomSubmit, leaseUnsettled, markLeaseLost, params?.sittingId, readAttemptStatus, reportBuffering, roomScope, user?.id]);

  const submitRoom = useCallback(async () => {
    if (!attempt || closedElsewhereRef.current || ['submitting', 'results', 'sealed'].includes(phase)) return;
    setSubmitBlocked('');
    if (leaseUnsettled()) { setSubmitBlocked(LEASE_UNSETTLED_MESSAGE); return; }
    if (leaseRef.current.lost) { setSubmitBlocked('Another tab is editing this test. Select “Use this tab” before submitting.'); return; }
    if (divergencesRef.current.length) { setSubmitBlocked('Choose which answer to keep for each highlighted question before submitting.'); return; }
    // An idle tab may hold an expired token: renew first (a replaced token ends the attempt's write right).
    if (leaseRef.current.guarded) await renewLease(EXAM_PRE_SUBMIT_DEADLINE_MS).catch(() => {});
    if (closedElsewhereRef.current) return;
    if (leaseRef.current.lost) { setSubmitBlocked('Another tab is editing this test. Select “Use this tab” before submitting.'); return; }
    const [clean] = await Promise.all([coordinatorRef.current?.flush?.(), flagApi.flush()]);
    if (closedElsewhereRef.current) return;
    if (!clean) {
      setSubmitBlocked('Some answers have not been saved. Check your connection, select “Retry”, then submit again to avoid losing answers.');
      return;
    }
    setPhase('submitting');
    if (testData?.skill_drill_homework) {
      audioRef.current?.pause();
      await boundedExamFlush([drillPlayback.current()], EXAM_PRE_SUBMIT_DEADLINE_MS);
    }
    await runRoomSubmit(0);
  }, [attempt, drillPlayback, flagApi.flush, leaseUnsettled, phase, renewLease, runRoomSubmit, testData?.skill_drill_homework]);

  const retryRoomSubmit = useCallback(() => { void runRoomSubmit(0); }, [runRoomSubmit]);

  // Answers kept on this device that the server has not acked. Only looked at while the lease is
  // lost or unsettled: the copy may hold older rows, and a writing tab has the coordinator.
  const unsentInCopy = useCallback((): number[] => {
    if (!roomScope || leaseClosedRef.current || !(leaseRef.current.lost || leaseUnsettled())) return [];
    const copy: any = readLocalCopy(roomStorage(), roomScope);
    return Object.entries<any>(copy?.answers || {})
      .filter(([q, entry]) => typeof entry?.value === 'string' && !sameValue(entry.value, ackedRef.current.get(Number(q))))
      .map(([q]) => Number(q));
  }, [leaseUnsettled, roomScope]);
  const askingForLease = useCallback(() => leaseBusyRef.current || leaseAgainRef.current, []);

  // Also the door of the hand-over to another tab, which opens only at 0. Counts each question once;
  // a lost lease with every answer saved is 0, a request still running is at least 1.
  const roomFlush = useCallback(async () => {
    const coordinator = coordinatorRef.current;
    const over = () => !!closedElsewhereRef.current || leaseClosedRef.current;
    if (!coordinator || over()) return { unsaved: 0 };
    const clean = await coordinator.flush?.();
    if (over()) return { unsaved: 0 };
    const open = new Set<number>([...divergencesRef.current.map((item) => item.q), ...unsentInCopy()]);
    if (!clean) for (const q of coordinator.snapshot?.().keys() ?? []) open.add(Number(q));
    return { unsaved: Math.max(open.size, !clean || leaseUnsettled() || askingForLease() ? 1 : 0) };
  }, [askingForLease, leaseUnsettled, unsentInCopy]);

  // FR-014: write every answer the server has not acked yet, read it back.
  const writeRoomCopy = useCallback(() => {
    if (!roomScope || !attempt || closedElsewhereRef.current) return false;
    const entries: Record<string, { value: string; baseValue?: string | null }> = {};
    const keys = new Set<number>([...answersRef.current.keys(), ...ackedRef.current.keys(), ...divergenceBaseRef.current.keys()]);
    const choices = new Map(divergencesRef.current.map((item) => [item.q, item.pending]));
    for (const q of keys) {
      // The text of an open choice, not what a reload from the server left in memory.
      const value = choices.get(q) ?? (answersRef.current.get(q) || '');
      if (divergenceBaseRef.current.has(q)) {
        // An open choice keeps the base the text was typed against, so a reload
        // finds the same divergence again instead of a "safe" send (FR-005).
        const original = divergenceBaseRef.current.get(q);
        entries[String(q)] = original === undefined ? { value } : { value, baseValue: original };
        continue;
      }
      const base = ackedRef.current.get(q) ?? null;
      if (value !== (base ?? '')) entries[String(q)] = { value, baseValue: base };
    }
    if (!Object.keys(entries).length) return true;
    const started = Date.parse(attempt.started_at);
    const expiresAt = localCopyExpiry({
      deadline: Number.isFinite(started) ? started + ROOM_RESUME_WINDOW_MS - clockOffsetMsRef.current : null,
    });
    return writeLocalCopy(roomStorage(), { ...roomScope, answers: entries as any, expiresAt });
  }, [attempt, roomScope]);
  const saveRoomLocalCopy = useCallback(() => {
    if (!roomScope || !attempt || closedElsewhereRef.current) return false;
    void coordinatorRef.current?.flush?.({ keepalive: true });
    return writeRoomCopy();
  }, [attempt, roomScope, writeRoomCopy]);

  const selfSelected = !!attempt && !params?.classItem && !params?.sittingId && !params?.adminPreview && !params?.mockEmbed
    && attempt.attempt_purpose !== 'mock_delivery';
  // FR-012: "Abandon test" for a learner's own self-selected attempt (route of G08-T23).
  const abandonRoom = useCallback(async () => {
    if (!attempt) return;
    // A refused abandon must reject: the shell drops the attempt's local copy on every resolved call.
    if (leaseUnsettled()) { setRoomNotice(LEASE_UNSETTLED_MESSAGE); throw new Error('abandon-blocked'); }
    try {
      await abandonRequest(attempt.attempt_id, leaseRef.current.token);
    } catch (caught: any) {
      if (caught?.status === 401) { setRoomSession('expired'); throw caught; }
      if (classifyLeaseError(caught).kind === 'lost') { markLeaseLost(); setRoomNotice('Another tab is editing this test. Select “Use this tab” before abandoning.'); throw caught; }
      const reason = String(caught?.detail?.reason || '');
      if (caught?.status === 409 && reason === 'already_submitted') {
        window.location.assign(listeningReviewHref(attempt.attempt_id, params?.from || null, { classItem: params?.classItem || null }));
        return;
      }
      if (caught?.status === 409 && reason === 'resume_expired') {
        audioRef.current?.pause();
        setRoomSubmit({ outcome: 'expired', message: ROOM_ABANDON_MESSAGES.resume_expired });
        return;
      }
      if (caught?.status === 409) { setRoomNotice(ROOM_ABANDON_MESSAGES[reason] || ROOM_ABANDON_MESSAGES.attempt_changed); throw caught; }
      setRoomNotice('Unable to abandon the test. Check your connection and try again.');
      throw caught;
    }
    collectionFrozenRef.current = true;
    coordinatorRef.current?.dispose?.();
    audioRef.current?.pause();
    if (roomScope) clearLocalCopy(roomStorage(), roomScope);
    window.location.assign(backHref);
  }, [abandonRequest, attempt, backHref, leaseUnsettled, markLeaseLost, params?.classItem, params?.from, roomScope]);

  // FR-005: "Use this tab" takes the lease back and replays this tab's unsaved
  // answers against what the server holds now.
  const clearLeaseOnline = useCallback(() => {
    if (leaseOnlineRef.current) { window.removeEventListener('online', leaseOnlineRef.current); leaseOnlineRef.current = null; }
  }, []);
  const applyLease = useCallback(async (initial: boolean) => {
    if (!attempt || leaseBusyRef.current) return;
    leaseBusyRef.current = true; setLeaseTaking(true);
    const generation = leaseGenRef.current;
    const stale = () => generation !== leaseGenRef.current;
    try {
      // Typing is locked while the lease is pending or failed (see `updateAnswer`), so
      // nothing typed on this tab can exist here: the canonical answers are the whole picture.
      const restored: AnswerMap = new Map(initial ? answersRef.current : []);
      await acquireLease(attempt, restored, initial ? undefined : new Map(answersRef.current), stale);
      if (stale()) return;
      answersRef.current = restored; setAnswers(new Map(restored));
      ackedRef.current = new Map(ackedSeedRef.current || restored);
      coordinatorRef.current?.seed?.(restored);
      if (leaseRef.current.guarded && (!tabRightRef.current || leaseAgainRef.current)) {
        // The tab lost its lock while this request was running, so another tab may hold a newer
        // lease. Send nothing with this one; keep the answers here and ask again when the tab is back.
        markLeaseLost(); writeRoomCopy();
      } else for (const { q, value } of replayRef.current) coordinatorRef.current?.update(Number(q), value);
      replayRef.current = [];
      moveLease('ready'); leaseReadyRef.current.resolve(); leaseFailuresRef.current = 0; setLeaseStopped(false);
      setRoomNotice('');
    } catch (caught: any) {
      if (caught instanceof LeaseStale || stale()) return; // an older request answering late changes nothing
      if (classifyLeaseError(caught).kind === 'closed') {
        const now = await closeIfOver();
        if (now === 'closed' || now === 'left' || stale()) return;
      }
      if (caught?.status === 401) setRoomSession('expired');
      if (initial) {
        // Saves wait with a retriable failure; take the lease again shortly.
        // Never advise a reload. Nothing was typed here (the fields are locked), so there is no device copy to claim.
        setRoomNotice('Unable to confirm your saved answers yet. Keep this page open; we are trying again.');
        moveLease('failed'); leaseReadyRef.current.resolve();
        // H108: only a transient failure is retried, spaced out and capped; a final answer says why.
        const online = typeof navigator === 'undefined' ? true : navigator.onLine;
        // Offline waits for the `online` event and does not use up the retry budget.
        if (online) leaseFailuresRef.current += 1;
        const plan = planInitialLeaseRetry(caught, Math.max(1, leaseFailuresRef.current), online);
        const restart = () => { leaseRetryRef.current = null; moveLease('pending'); leaseReadyRef.current = (() => { let resolve: () => void = () => {}; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; })(); void applyLeaseRef.current(true); };
        if (plan.action === 'wait') leaseRetryRef.current = setTimeout(restart, plan.delayMs);
        else if (plan.action === 'wait-online') {
          clearLeaseOnline();
          const onOnline = () => { leaseOnlineRef.current = null; restart(); };
          leaseOnlineRef.current = onOnline; window.addEventListener('online', onOnline, { once: true });
        } else if (plan.action === 'exhausted') { setLeaseStopped(true); setRoomNotice('We could not confirm your saved answers. Check your connection, then select Retry.'); }
        else { setLeaseStopped(plan.kind !== 'closed'); setRoomNotice(plan.kind === 'closed' ? LEASE_CLOSED_MESSAGE
          : plan.kind === 'tab' ? LEASE_OTHER_TAB_MESSAGE
            : LEASE_ACCOUNT_MESSAGE); }
      } else if (!leaseAgainRef.current) {
        const kind = classifyLeaseError(caught).kind;
        if (kind === 'closed') {
          leaseClosedRef.current = true; setLeaseClosed(true); setLeaseStopped(false); setRoomNotice(LEASE_CLOSED_MESSAGE);
        } else if (kind === 'transient' || caught?.status === 401) setRoomNotice('Unable to switch to this tab. Check your connection and try again.');
        else { setLeaseStopped(true); setRoomNotice(caught?.status === 409 ? LEASE_OTHER_TAB_MESSAGE : LEASE_ACCOUNT_MESSAGE); }
      }
    } finally {
      leaseBusyRef.current = false; setLeaseTaking(false);
      // A newer attempt was entered while this request was in flight and had to skip its own: take its lease now.
      if (stale() && !leaseUnmountedRef.current && leaseStateRef.current === 'pending' && canWriteRef.current) void applyLeaseRef.current(true);
      const again = leaseAgainRef.current && !stale() && tabRightRef.current && leaseStateRef.current === 'ready' && leaseRef.current.guarded && !leaseClosedRef.current;
      leaseAgainRef.current = false;
      if (again) void applyLeaseRef.current(false);
      else setLeaseResuming(false);
    }
  }, [acquireLease, attempt, clearLeaseOnline, closeIfOver, markLeaseLost, moveLease, writeRoomCopy]);
  applyLeaseRef.current = applyLease;
  const takeOverLease = useCallback(() => applyLease(false), [applyLease]);

  const resolveLeaseChoice = useCallback((q: number, choice: 'mine' | 'stored') => {
    const open = divergencesRef.current.find((item) => item.q === q);
    if (!open) return;
    const mine = open.pending;
    const action = resolveDivergence({ ...open, pending: mine }, choice);
    setDivergenceList(removeDivergence(divergencesRef.current, q));
    divergenceBaseRef.current.delete(q);
    if (typeof open.stored === 'string') ackedRef.current.set(q, open.stored); else ackedRef.current.delete(q);
    if (action.action === 'discard') {
      const next = new Map(answersRef.current);
      if (action.value) next.set(q, action.value); else next.delete(q);
      answersRef.current = next; setAnswers(next);
      if (user?.id && attempt) removeAckedFromCopy(roomStorage(), { surface: 'listening', ownerKey: user.id, attemptKey: attempt.attempt_id, entries: [{ q, value: mine }] });
    }
    coordinatorRef.current?.update(q, action.value);
  }, [attempt, setDivergenceList, user?.id]);

  // The answers read from the server replace the ones on this page, except an answer still waiting to
  // be saved: it stays and is sent again while the server holds what it was typed over. One that
  // another tab changed meanwhile loses to the server (same rule as Reading).
  const keepUnsent = useCallback((server: AnswerMap) => {
    const base = ackedRef.current; const local = answersRef.current;
    // By value, not from the save queue: a save that was due while this tab could not write left the queue unsent.
    const pending = [...new Set([...local.keys(), ...base.keys()])].filter((q) => (local.get(q) ?? '') !== (base.get(q) ?? ''));
    const { answers: next, keep } = reconcileReadingReload({ server, base, pending, local });
    ackedRef.current = new Map(server);
    answersRef.current = next; setAnswers(new Map(next));
    coordinatorRef.current?.seed?.(next);
    // An unsaved answer that lost to the server must not go up later with the slow retry.
    for (const q of coordinatorRef.current?.snapshot?.().keys() ?? []) coordinatorRef.current.discard(q);
    for (const q of keep) coordinatorRef.current?.update(q, next.get(q) ?? '');
  }, []);

  // FR-015: a read-only tab reloads the canonical answers and stays silent.
  const reloadRoomFromServer = useCallback(() => rereadFromServer(async ({ isCurrent, signal }) => {
    if (!params || !attempt) return;
    const sentAt = Date.now();
    const payload = await window.api.getWith<any>(resumePath(params), {}, { noRedirect: true, signal });
    if (!isCurrent()) return;
    const receivedAt = Date.now();
    const canonical = normalizeListeningResume(payload);
    if (!canonical || canonical.attempt_id !== attempt.attempt_id) {
      // Unknown: reject, so the room says so and offers "Reload" instead of opening old answers for editing.
      if (await closeIfOver(isCurrent) === 'unknown') throw new Error('attempt-status-unknown');
      return;
    }
    clockOffsetMsRef.current = clockOffsetMs(canonical.server_now, sentAt, receivedAt, clockOffsetMsRef.current);
    const restored = listeningAnswersFromRows(canonical.answers);
    const canonicalStored = listeningStoredValuesFromRows(canonical.answers);
    if (restored.size > 0) { serverHasOneRef.current = true; setNothingSavedVisible(false); }
    // A guarded attempt compares the device copy again once it has the lease.
    if (!leaseRef.current.guarded) { keepUnsent(restored); return; }
    ackedRef.current = new Map(canonicalStored);
    answersRef.current = restored;
    setAnswers(new Map(restored));
    coordinatorRef.current?.seed?.(restored);
  }), [attempt, closeIfOver, keepUnsent, params, rereadFromServer, resumePath]);
  useEffect(() => {
    leaseUnmountedRef.current = false;
    return () => {
    leaseUnmountedRef.current = true;
    // A stopped chain leaves the loading screen behind: a page shown again (Back) reads its attempt afresh.
    if (startingRef.current) { startingRef.current = null; bootKeyRef.current = ''; }
    submitOwnerRef.current = null;
    leaseGenRef.current += 1;
    if (leaseRetryRef.current) clearTimeout(leaseRetryRef.current);
    if (leaseOnlineRef.current) window.removeEventListener('online', leaseOnlineRef.current);
    };
  }, []);

  // FR-005: both values stay in the local copy while a choice is open or the tab is read-only.
  useEffect(() => {
    if (divergences.length || leaseLost) saveRoomLocalCopy();
  }, [divergences, leaseLost, saveRoomLocalCopy]);

  // FR-014: leaving the page (reload, closed tab) while an answer is not on the
  // server yet, e.g. offline, keeps it on this device; "Resume test" sends it again.
  useEffect(() => {
    if (!examRoom || phase !== 'inprogress') return undefined;
    const keepCopy = () => { saveRoomLocalCopy(); };
    window.addEventListener('pagehide', keepCopy);
    return () => window.removeEventListener('pagehide', keepCopy);
  }, [examRoom, phase, saveRoomLocalCopy]);
  const onRoomWriteRight = useCallback((canWrite: boolean) => {
    if (closedElsewhereRef.current) return;
    const back = canWrite && !tabRightRef.current;
    tabRightRef.current = canWrite; setTabRight(canWrite);
    const settledLease = leaseStateRef.current === 'ready' && leaseRef.current.guarded;
    canWriteRef.current = canWrite && !leaseRef.current.lost;
    if (!canWrite) {
      // The reload that comes with taking the tab back replaces the answers in memory.
      if (settledLease) writeRoomCopy();
      leaseAgainRef.current = false;
      audioRef.current?.pause(); setPlaying(false); setLeaseTaking(false); return;
    }
    if (leaseStateRef.current === 'pending') {
      if (back && leaseBusyRef.current) leaseAgainRef.current = true;
      void applyLease(true); return;
    }
    // Without a server lease nothing is asked again: what was refused meanwhile goes up now.
    if (back && !leaseRef.current.guarded) coordinatorRef.current?.retryFailed?.();
    // The learner pressed "Use this tab" (or "Reload"): the tab that wrote meanwhile holds the server's
    // lease, whether or not this one was told, so ask for it now. A lease lost while the
    // tab kept its lock went to another device: that one is only taken back by a press (FR-005).
    if (!back || !settledLease || leaseClosedRef.current) return;
    markLeaseLost(); setLeaseResuming(true); setRoomNotice('');
    if (leaseBusyRef.current) leaseAgainRef.current = true; else void applyLease(false);
  }, [applyLease, markLeaseLost, writeRoomCopy]);

  const changeTextSize = useCallback((nextValue: string) => {
    const normalized = normalizeTextSize(nextValue);
    setTextSize(normalized);
    try {
      localStorage.setItem(TEXT_SIZE_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota or restricted-context errors.
    }
  }, []);

  useEffect(() => {
    const previousTextSize = document.body.dataset.textSize;
    try {
      setTextSize(normalizeTextSize(localStorage.getItem(TEXT_SIZE_STORAGE_KEY)));
    } catch {
      // Keep default 'medium' when storage cannot be read.
    }
    return () => {
      if (previousTextSize === undefined) delete document.body.dataset.textSize;
      else document.body.dataset.textSize = previousTextSize;
    };
  }, []);

  useEffect(() => {
    document.body.dataset.textSize = textSize;
  }, [textSize]);

  useEffect(() => {
    if (!isActiveAudioPhase || audioError || audioEnded) stopBuffering();
  }, [audioEnded, audioError, isActiveAudioPhase, stopBuffering]);

  useEffect(() => {
    audioSessionTokenRef.current += 1;
    stopBuffering();
    return () => {
      clearBufferingTimer();
    };
  }, [audioReloadKey, testData?.audio_url, clearBufferingTimer, stopBuffering]);

  useEffect(() => {
    const clampedVolume = Math.min(1, Math.max(0, volume));
    const audio = audioRef.current;
    if (audio) audio.volume = clampedVolume;
    const sample = sampleAudioRef.current;
    if (sample) sample.volume = clampedVolume;
  }, [volume, audioReloadKey, testData?.audio_url, phase, examRoom]);

  // LISTENING-TAB-GUARD-1 (D-282): single-writer tab guard when `!examRoom`.
  const reloadNonRoomFromServer = useCallback(() => rereadFromServer(async ({ isCurrent, signal }) => {
    if (!params || !attempt) return;
    const sentAt = Date.now();
    const path = resumePath(params);
    const payload = typeof window.api?.getWith === 'function'
      ? await window.api.getWith<any>(path, {}, { noRedirect: true, signal })
      : await window.api.get<any>(path);
    if (!isCurrent()) return;
    const receivedAt = Date.now();
    const canonical = normalizeListeningResume(payload);
    if (!canonical || canonical.attempt_id !== attempt.attempt_id) {
      if (await closeIfOver(isCurrent) === 'closed') return;
      throw new Error('attempt-not-in-progress');
    }
    clockOffsetMsRef.current = clockOffsetMs(canonical.server_now, sentAt, receivedAt, clockOffsetMsRef.current);
    const restored = listeningAnswersFromRows(canonical.answers);
    if (restored.size > 0) { serverHasOneRef.current = true; setNothingSavedVisible(false); }
    setSaveStates(new Map());
    keepUnsent(restored);
    if (testData && !isPracticeListeningTest(testData, { sittingId: params?.sittingId })) {
      const nextAttempt: Attempt = { ...attempt, ...canonical };
      const nextOffset = await resolveAudioOffset(nextAttempt, testData);
      if (!isCurrent()) return;
      if (Number.isFinite(nextOffset)) {
        const clamped = Math.max(0, Number(nextOffset));
        const mediaDuration = Number(audioRef.current?.duration);
        const knownDuration = Number.isFinite(mediaDuration) && mediaDuration > 0
          ? mediaDuration
          : (Number(testData.audio_duration_seconds) || duration || 0);
        if (knownDuration > 0 && clamped >= knownDuration) {
          audioRef.current?.pause();
          setPlaying(false);
          audioEndedRef.current = true;
          setAudioEnded(true);
          setAudioPromptOpen(false);
          lastAudioPositionRef.current = knownDuration;
          setResumeOffset(knownDuration);
          setCurrentTime(knownDuration);
        } else {
          const target = knownDuration > 0 ? Math.min(clamped, Math.max(0, knownDuration - 0.25)) : clamped;
          lastAudioPositionRef.current = target;
          setResumeOffset(clamped);
          if (audioRef.current) {
            try { audioRef.current.currentTime = target; } catch {}
          }
          setCurrentTime(target);
          audioEndedRef.current = false;
          setAudioEnded(false);
        }
      }
    }
  }), [attempt, closeIfOver, duration, keepUnsent, params, rereadFromServer, resolveAudioOffset, resumePath, testData]);

  // The server refused the submit because the attempt is over: the recording ends with it.
  const roomOver = roomSubmit.outcome === 'abandoned' || roomSubmit.outcome === 'expired';
  useEffect(() => {
    if (!roomOver) return;
    audioRef.current?.pause();
    setPlaying(false);
    stopBuffering();
    setAudioPromptOpen(false);
  }, [roomOver, stopBuffering]);

  const nonRoomGuardEnabled = Boolean(
    !examRoom
    && !params?.adminPreview
    && !params?.mockEmbed
    && !closedElsewhere
    && attempt?.attempt_id
    && (phase === 'inprogress' || phase === 'submitting'),
  );
  const nonRoomTabGuard = useListeningTabGuard({
    enabled: nonRoomGuardEnabled,
    attemptKey: attempt?.attempt_id || '',
    flush: () => {
      if (nonRoomSubmittingRef.current) return Promise.resolve({ secured: false, unsaved: 1 });
      return flushListeningCoordinatorForHandover(coordinatorRef.current);
    },
    reloadFromServer: reloadNonRoomFromServer,
    // The lock goes back once the last saves have answered (five seconds at most), so entering again reads them.
    onBeforeStop: async () => {
      await coordinatorRef.current?.flush?.({ keepalive: true });
      await boundedExamFlush([...savesOnTheWayRef.current].map((save) => save.catch(() => {})), 5_000);
    },
    onLoseWriteRight: () => {
      audioRef.current?.pause();
      setPlaying(false);
      stopBuffering();
      setAudioPromptOpen(false);
      setSubmitOpen(false);
    },
  });
  nonRoomCanEditRef.current = nonRoomTabGuard.canEdit;
  nonRoomCanPersistRef.current = nonRoomTabGuard.canPersist;
  // Answers refused while another tab held the right are sent once this tab writes again.
  useEffect(() => { if (!examRoom && nonRoomTabGuard.canEdit) coordinatorRef.current?.retryFailed?.(); }, [examRoom, nonRoomTabGuard.canEdit]);
  nonRoomCanSubmitRef.current = nonRoomTabGuard.canSubmit;
  stopNonRoomTabGuardRef.current = nonRoomTabGuard.stopNow;

  useDialogFocus({ open: audioPromptOpen && !examRoom && nonRoomTabGuard.canEdit, busy: true, onClose: () => {}, dialogRef: audioDialogRef, initialFocusRef: audioPlayRef });
  useDialogFocus({ open: submitOpen && !examRoom && nonRoomTabGuard.canEdit, busy: phase === 'submitting', onClose: () => setSubmitOpen(false), dialogRef: submitDialogRef, initialFocusRef: submitCancelRef });

  if (retiredAttempt) return <CorePlayerRetiredNotice backHref={backHref} />;
  if (phase === 'results' && testData) return <ResultView result={result} attempt={attempt} test={testData} from={params?.from || (params?.classItem ? 'my-class' : null)} sittingId={params?.sittingId || null} classItem={params?.classItem} adminPreview={!!params?.adminPreview} onRetry={!params?.sittingId && !params?.mockEmbed && !params?.adminPreview && params?.from !== 'mock' ? () => { void retryFromResult(); } : undefined} />;
  if (phase === 'capture' && result) return <MockPostTestCapture
    skill="listening"
    envelope={result}
    onComplete={(payload) => {
      if (payload?.result) { setResult(payload.result); setPhase('results'); }
      else setPhase('sealed');
    }}
  />;

  const audioElement = testData ? <audio
      key={`${testData.audio_url}:${audioReloadKey}`}
      ref={audioRef}
      src={testData.audio_url}
      preload="auto"
      onLoadedMetadata={(event) => {
        const audio = event.currentTarget;
        audio.volume = Math.min(1, Math.max(0, volume));
        applyListeningSpeed(audio, speedAllowed ? practiceSpeedRef.current : 1);
        setDuration(Number.isFinite(audio.duration) ? audio.duration : testData.audio_duration_seconds || 0);
        if (resumeOffset != null && !practice) { const target = Math.min(resumeOffset, Math.max(0, audio.duration - 0.25)); try { audio.currentTime = target; lastAudioPositionRef.current = target; setCurrentTime(target); } catch {} }
        // Practice audio loads again from its start.
        if (practice) {
          reachedPartRef.current = Math.min(reachedPartRef.current, partAtTime(testData.cue_points, audio.currentTime));
          setCurrentTime(audio.currentTime);
        }
        applyAudioError(''); setAudioRetrying(false);
        // The sound itself may still be missing, and the browser does not fire `waiting` again.
        if (!audio.paused && audio.readyState < 3) startBufferingDelay();
      }}
      onTimeUpdate={(event) => {
        const audio = event.currentTarget;
        if (audio === audioRef.current && audio.readyState >= 1) {
          lastAudioPositionRef.current = practice
            ? audio.currentTime
            : Math.max(audio.currentTime, lastAudioPositionRef.current ?? 0);
          // For a browser that plays on without a `playing` event.
          if (stallRef.current && !audio.paused && audio.currentTime > stallRef.current.at + 1) audioResumed();
        }
        const { a, b } = practiceLoopRef.current;
        if (loopControlsRef.current && a != null && b != null && audio.currentTime >= b) audio.currentTime = a;
        setCurrentTime(audio.currentTime);
      }}
      onWaiting={(event) => {
        if (event.currentTarget === audioRef.current) startBufferingDelay();
      }}
      onPlaying={(event) => {
        if (event.currentTarget !== audioRef.current) return;
        stopBuffering();
        audioResumed();
      }}
      onPlay={(event) => {
        if (!examRoomRef.current && !nonRoomCanEditRef.current) {
          event.currentTarget.pause();
          setPlaying(false);
          return;
        }
        setPlaying(true); audioEndedRef.current = false; setAudioEnded(false);
      }}
      onPause={() => { stopBuffering(); setPlaying(false); }}
      onEnded={() => { audioEndedRef.current = !practice; stopBuffering(); setPlaying(false); setAudioEnded(!practice); if (practice) setPlaybackStarted(false); }}
      onError={() => setAudioError(prepareAudioError())}
    /> : null;

  const soundCheckSection = phase === 'prestart' && (testData ? !practice : admissionRequired) && !params?.mockEmbed ? (
    <section className="ft-rules" aria-labelledby="listening-sound-check-title">
      <h2 id="listening-sound-check-title">Sound check</h2>
      <p>Put on your headphones and play the sample. Adjust the volume until you can hear it clearly.</p>
      <p>The sample is not part of the test.{!resumeAvailable ? (timedByMock ? ' The timer has not started.' : ' The test has not started.') : ''}</p>
      <div className="ft-audio-controls">
        {examRoom ? <Button variant="secondary" onClick={() => void toggleSampleAudio()}>{samplePlaying ? 'Pause sample' : 'Play sample'}</Button> : <button
          className="ft-control-btn ghost"
          type="button"
          onClick={() => void toggleSampleAudio()}
        >
          {samplePlaying ? 'Pause sample' : 'Play sample'}
        </button>}
        <label>
          Volume{' '}
          <input
            aria-label="Sound check volume"
            type="range"
            min="0"
            max="100"
            value={Math.round(volume * 100)}
            onChange={(event) => {
              const next = Math.min(1, Math.max(0, Number(event.target.value) / 100));
              if (sampleAudioRef.current) sampleAudioRef.current.volume = next;
              setVolume(next);
            }}
          />
        </label>
      </div>
      {sampleError ? <p className="ft-audio-error" role="alert">{sampleError}</p> : null}
      <audio
        ref={attachSampleAudio}
        src="/audio/sound-check.mp3"
        preload="none"
        onPlay={() => setSamplePlaying(true)}
        onPause={() => setSamplePlaying(false)}
        onEnded={() => setSamplePlaying(false)}
        onError={() => {
          setSamplePlaying(false);
          setSampleError('Could not load the sound-check sample. Check your connection and try again.');
        }}
      />
    </section>
  ) : null;

  if (examRoom) {
    // FR-001: the single branch point, after every hook.
    if (phase === 'error' && cambridgeBlocked) {
      return <main className="listening-next-shell"><CambridgeCohortNotice skill="listening" backHref={backHref} /></main>;
    }
    const questionsBySection = new Map<number, number[]>(sections.map((section: any) => [
      Number(section.section_num), questionsForSection(section).map((question: any) => Number(question.q_num)).filter(Number.isFinite),
    ]));
    const policy = testData ? listeningAudioPolicy(testData, { sittingId: params?.sittingId }) : 'practice';
    const leaseLocked = leaseState === 'pending' || leaseState === 'failed';
    const fullTest = !!testData && testData.test_type === 'full' && !params?.mockEmbed && !params?.adminPreview && !params?.classItem;
    const roomView = <ListeningTestRoom
      phase={phase === 'submitting' ? 'inprogress' : phase}
      error={error}
      errorLinks={errorLinks}
      startNotice={startNotice}
      startQuestion={plan?.kind === 'ask' ? plan : null}
      startWarning={startWarning}
      askAgain={askAgain}
      startBlocked={plan?.kind === 'blocked'}
      title={paperTitle}
      practice={practice}
      isFullTest={fullTest}
      adminPreview={!!params?.adminPreview}
      embedded={!!params?.mockEmbed}
      attemptId={attempt?.attempt_id || null}
      ownerKey={user?.id || ''}
      backHref={backHref}
      closedElsewhere={closedElsewhere}
      tabGuardEnabled={!nonRoomTabGuard.holdingOrReleasing}
      sectionNums={sections.map((section: any) => Number(section.section_num))}
      activeSection={activeSection}
      questionsBySection={questionsBySection}
      answers={answers}
      saveStates={saveStates}
      lastSavedAt={lastSavedAt}
      currentQuestion={currentQuestion}
      reviewQuestions={reviewQuestions}
      flagsReady={!!params?.adminPreview || flagApi.ready}
      resumeAvailable={resumeAvailable}
      admissionRequired={admissionRequired}
      allowNewAttempt={!(isFullListeningEntry && !allowNarrowSectionEntry) && (!openGuarded || guardedReplaceable)}
      mayBeOpenElsewhere={openGuarded}
      savedAnswerCount={answers.size}
      submitBlocked={roomNotice || submitBlocked}
      session={roomSession}
      audio={{
        policy,
        playing,
        buffering: buffering && !audioError && !audioEnded,
        started: playbackStarted,
        ended: audioEnded,
        current: currentTime,
        duration,
        error: audioError,
        retrying: audioRetrying,
        needsGesture: audioPromptOpen,
        // Heard once: the recording must not start while no answer can be written. A mock test runs on the server's clock.
        playLocked: leaseLocked && policy === 'test' && !timedByMock && !playbackStarted,
        element: audioElement,
        onPlay: () => { if (canWriteRef.current && !closedElsewhereRef.current && !roomOver) void startAudio(); },
        onPause: () => { if (policy === 'practice') { audioRef.current?.pause(); setPlaying(false); } },
        onSeek: (seconds: number) => { if (policy === 'practice' && audioRef.current) seekPracticeAudio(seconds); },
        ...(policy === 'practice' ? {
          speed: practiceSpeed,
          loop: practiceLoop,
          onSpeed: (speed: number) => {
            practiceSpeedRef.current = speed; setPracticeSpeed(speed);
            applyListeningSpeed(audioRef.current, speed);
            rememberListeningSpeed(user?.id, speed);
          },
          onSetA: () => changePracticeLoop({ a: audioRef.current?.currentTime ?? 0 }),
          onSetB: () => {
            const now = audioRef.current?.currentTime ?? 0;
            const start = practiceLoopRef.current.a;
            // A point at or before A gives no stretch to repeat.
            if (start != null && now > start) changePracticeLoop({ a: start, b: now });
          },
          onClearLoop: () => changePracticeLoop({}),
          onLoopControls: (shown: boolean) => { loopControlsRef.current = shown; },
        } : {}),
        onRetry: () => { void retryAudio(); },
        volume,
        onVolume: setVolume,
      }}
      textSize={textSize}
      onTextSize={changeTextSize}
      lease={{ lost: leaseLost, taking: leaseTaking, loading: (leaseState === 'pending' && leaseTaking) || leaseResuming, stopped: leaseStopped,
        // One line at a time: the shell's own line has the button while another tab of this browser writes.
        canTakeOver: tabRight && !leaseResuming && !leaseClosed,
        waitReason: leaseResuming ? LEASE_UNSETTLED_MESSAGE : undefined, closedReason: leaseClosed ? LEASE_CLOSED_MESSAGE : undefined,
        holdsWork: () => unsentInCopy().length > 0 || (leaseStateRef.current === 'ready' && askingForLease()), divergences, onTakeOver: () => { void takeOverLease(); }, onResolve: resolveLeaseChoice }}
      submit={{ outcome: roomSubmit.outcome, message: roomSubmit.message, onSubmit: submitRoom, onRetry: retryRoomSubmit }}
      renderSection={(sectionNum: number) => <ExamImageProvider {...imageRoom} scope={`${imageScope}:${sectionNum}`}><div onFocusCapture={(event) => {
        const target = (event.target as HTMLElement).closest<HTMLElement>('[data-q-num]');
        const qNum = Number(target?.dataset.qNum || 0);
        if (qNum) setCurrentQuestion(qNum);
      }}>{sections.filter((section: any) => Number(section.section_num) === sectionNum).map((section: any) => <section className="ielts-section" key={section.section_num}>
        <div className="ielts-section-label">PART {section.section_num}</div><h2 className="ielts-section-title">{questionRange(section)}</h2>
        {(section.exercises || []).map((exercise: any, index: number) => <Exercise key={exercise.id || index} exercise={exercise} answers={answers} saveStates={saveStates} disabled={leaseLocked || leaseLost || Boolean(closedElsewhere)} onAnswer={(q: number, v: string) => { if (canWriteRef.current && !closedElsewhereRef.current) updateAnswer(q, v); }} />)}
      </section>)}</div></ExamImageProvider>}
      onStartFresh={() => { void startFreshIfAllowed(); }}
      onResume={resume}
      onReload={() => { void bootWithRecovery(); }}
      onJump={jumpToQuestion}
      onToggleFlag={toggleFlag}
      onRetrySaves={() => {
        setRoomNotice('');
        if (leaseStateRef.current === 'failed') {
          if (leaseRetryRef.current) { clearTimeout(leaseRetryRef.current); leaseRetryRef.current = null; }
          clearLeaseOnline(); leaseFailuresRef.current = 0; setLeaseStopped(false);
          moveLease('pending');
          let resolve: () => void = () => {};
          leaseReadyRef.current = { promise: new Promise<void>((done) => { resolve = done; }), resolve };
          void applyLease(true);
        } else if (leaseStopped && leaseRef.current.lost) { setLeaseStopped(false); void applyLease(false); }
        coordinatorRef.current?.retryFailed?.();
      }}
      flush={roomFlush}
      abandon={selfSelected ? abandonRoom : undefined}
      saveLocalCopy={saveRoomLocalCopy}
      reloadFromServer={reloadRoomFromServer}
      onWriteRightChange={onRoomWriteRight}
      nothingSavedAlarm={{ visible: nothingSavedVisible, onResendAll: resendEverything }}
      soundCheck={soundCheckSection}
    />;
    if (phase === 'prestart' && isFullListeningEntry && !resumeAvailable && !mockSectionPermitted && (admissionRequired || testData)) {
      return (
        <ExamEntryGate
          enabled
          measuring={mockSectionChecking}
          preferOuterViewport={Boolean(params?.mockEmbed)}
          alreadyRunning={admissionRequired}
          surface="/listening/test/session"
          backHref={backHref}
          backLabel="Back to Listening"
          practiceHref="/practice"
          blockFrame={ListeningRoomScreen}
          loadingFallback={<main className="listening-next-shell" data-exam-room-pending><div className="empty-state">Đang tải bài Listening…</div></main>}
        >
          {roomView}
        </ExamEntryGate>
      );
    }
    return roomView;
  }

  const activeSectionData = sections.find((section: any) => Number(section.section_num) === activeSection);
  const activeSectionQuestions = questionsForSection(activeSectionData);
  const nonRoomLocked = Boolean(closedElsewhere) || !nonRoomTabGuard.canEdit;
  const showNonRoomTabNotice = !examRoom
    && !closedElsewhere
    && ['inprogress', 'submitting'].includes(phase)
    && Boolean(testData)
    && hasListeningTabNotice(nonRoomTabGuard.state, nonRoomTabGuard.refused);

  return <>
    <a className="vh" href="#listening-paper">Skip to test content</a>
    <header className="exam-topbar listening-next-topbar" role="banner">
      <div className="exam-topbar__left">
        <div className="exam-topbar__candidate">Aver Learning <b>{params?.adminPreview ? 'Admin preview' : user?.email || 'Candidate'}</b></div>
        <div className="exam-topbar__section">{practice ? 'IELTS Listening Practice' : 'IELTS Listening'} · {paperTitle}</div>
      </div>
      <div className="listening-next-audio-state" aria-live="polite" hidden={!['inprogress', 'submitting'].includes(phase)}>
        <strong>{practice ? (playing ? 'Practice audio playing' : 'Practice audio ready') : audioEnded ? 'Audio has ended' : audioError ? 'Audio interrupted — reload audio' : buffering ? 'Audio is loading (slow connection)…' : playing ? 'Audio is Playing' : playbackStarted ? 'Audio paused' : 'Audio ready'}</strong>
        {practice ? <span>{formatTime(currentTime)} / {formatTime(duration)}</span> : <span>{audioEnded ? 'Listening test' : audioError ? 'Reload audio to continue' : buffering ? 'Please wait. Do not reload this page.' : playing ? 'Do not close this page' : 'Listening test'}</span>}
      </div>
      <div className="exam-topbar__right"><span className="listening-next-topbar-progress">{answers.size}/{total || '—'} answered</span></div>
    </header>
    <main className={`listening-next-shell${['inprogress', 'submitting'].includes(phase) ? ' is-testing' : ''}${params?.adminPreview ? ' is-preview' : ''}${showNonRoomTabNotice ? ' has-tab-notice' : ''}`}>
      {phase === 'loading' ? <div className="empty-state">Đang tải bài Listening…</div> : null}
      {phase === 'error' ? (cambridgeBlocked ? (
        <CambridgeCohortNotice skill="listening" backHref={backHref} />
      ) : (
        <section className="error-banner" role="alert"><p>{error}</p><div className="listening-next-actions">{errorLinks
          ? errorLinks.map((link, index) => <a key={link.href} className={`ft-control-btn${index ? ' ghost' : ''}`} href={link.href}>{link.label}</a>)
          : <><button className="ft-control-btn" type="button" onClick={() => void bootWithRecovery()}>Thử lại</button><a className="ft-control-btn ghost" href={backHref}>← Về danh sách đề</a></>}</div></section>
      )) : null}
      {phase === 'prestart' && admissionRequired ? (
        <ExamEntryGate
          enabled={isFullListeningEntry && !mockSectionPermitted}
          measuring={mockSectionChecking}
          preferOuterViewport={Boolean(params?.mockEmbed)}
          alreadyRunning
          surface="/listening/test/session"
          backHref={backHref}
          backLabel="Back to Listening"
          practiceHref="/practice"
          loadingFallback={<div className="empty-state">Đang tải bài Listening…</div>}
        >
          <section className="ft-prestart"><h1>Listening test</h1><p>Start the test to continue to Listening.</p>{soundCheckSection}<div className="listening-next-actions"><button className="ft-control-btn" type="button" onClick={() => void startFreshIfAllowed()}>Start test</button><a className="ft-control-btn ghost" href={backHref}>← Back</a></div></section>
        </ExamEntryGate>
      ) : null}
      {phase === 'prestart' && testData ? (
        <ExamEntryGate
          enabled={isFullListeningEntry && !resumeAvailable && !mockSectionPermitted}
          measuring={mockSectionChecking}
          preferOuterViewport={Boolean(params?.mockEmbed)}
          surface="/listening/test/session"
          backHref={backHref}
          backLabel="Back to Listening"
          practiceHref="/practice"
          loadingFallback={<div className="empty-state">Đang tải bài Listening…</div>}
        >
          <section className="ft-prestart">
            <p className="eyebrow">{practice ? 'LISTENING PRACTICE' : 'FULL LISTENING TEST'}</p>
            <h1>{paperTitle}</h1><p>{sections.length} parts · {total} questions</p>
            <div className="ft-rules"><ul><li>Your answers are saved automatically.</li><li>Reloading the page resumes your current attempt.</li><li>{practice ? 'You can pause, seek and replay the practice audio.' : 'The recording plays once. You cannot rewind or restart it.'}</li></ul></div>
            {soundCheckSection}
            {resumeAvailable ? <p className="ft-resume-note">{listeningResumeNote(answers.size, practice)}</p> : null}
            <div className="listening-next-actions"><a className="ft-control-btn ghost" href={backHref}>← Back</a>
              {resumeAvailable ? <button className="ft-control-btn" id="ft-resume-btn" type="button" onClick={resume}>Resume test</button> : null}
              {!(isFullListeningEntry && !allowNarrowSectionEntry) ? (
                <button className="ft-control-btn ghost" id="btn-start" type="button" onClick={() => askThenStart()}>{resumeAvailable ? 'Start a new attempt' : 'Start test'}</button>
              ) : null}
            </div>
          </section>
        </ExamEntryGate>
      ) : null}
      {['inprogress', 'submitting'].includes(phase) && testData ? <>
        {isFullListeningEntry && !params?.mockEmbed && !closedElsewhere && phoneGate.narrowDuringAttempt ? <FullTestNarrowNotice open minWidth={phoneGate.minViewportPx} /> : null}
        {params?.adminPreview ? <aside className="listening-admin-preview" role="status"><strong>Admin preview</strong><span>Preview only. Answers stay in this tab and no test attempt or result is saved.</span><span className="listening-admin-preview__actions"><a className="ft-control-btn ghost" href={`/listening/review?admin_test_id=${encodeURIComponent(testData.id)}`}>Review answers</a><a className="ft-control-btn ghost" href={backHref}>Back to tests</a></span></aside> : null}
        {showNonRoomTabNotice ? (
          <ListeningTabNotice
            state={nonRoomTabGuard.state}
            refused={nonRoomTabGuard.refused}
            onceAudio={!practice}
            onTakeover={nonRoomTabGuard.takeover}
            onReload={nonRoomTabGuard.reload}
          />
        ) : null}
        <section className="listening-next-part-strip" aria-label={`Part ${activeSection}`}>
          <strong>Part {activeSection}</strong><span>{activeSectionQuestions.length ? `Listen and answer questions ${activeSectionQuestions[0]?.q_num}–${activeSectionQuestions.at(-1)?.q_num}.` : 'Listen and answer the questions.'}</span>
        </section>
        <section className={`ft-sticky listening-next-player${practice ? ' is-practice' : ' is-full-test'}`} aria-label="Audio controls">
          {practice ? <>
            <div className="ft-sticky-row"><span className="ft-progress-text">Practice audio</span><span className="ft-time">{formatTime(currentTime)} / {formatTime(duration)}</span></div>
            <div className="ft-audio-bar ft-audio-bar--seekable"><div className="ft-audio-fill" style={{ width: `${duration ? currentTime / duration * 100 : 0}%` }} /></div>
          </> : <div className="listening-next-full-audio-copy"><span className="listening-next-headphones" aria-hidden="true">◉</span><span><strong>{audioEnded ? 'Audio has ended' : playing ? 'Audio is Playing' : playbackStarted ? 'Audio paused by the browser' : 'Audio ready'}</strong><small>{audioEnded ? 'Continue answering before you submit.' : 'The recording cannot be rewound or restarted.'}</small></span></div>}
          {audioError ? <div className="ft-audio-error" role="alert"><span>{audioError}</span><button className="ft-control-btn ghost" type="button" onClick={() => void retryAudio()} disabled={audioRetrying || nonRoomLocked}>{audioRetrying ? 'Reloading…' : 'Reload audio'}</button></div> : null}
          <div className="ft-audio-controls">
            {practice ? <><button className="ft-control-btn" type="button" disabled={nonRoomLocked} onClick={toggleAudio}>{playing ? 'Pause' : '▶ Play'}</button><input aria-label="Audio progress" type="range" min="0" max={Math.max(1, duration)} disabled={nonRoomLocked} value={currentTime} onChange={(event) => { if (nonRoomLocked) return; seekPracticeAudio(Number(event.target.value)); }} /></>
              : !audioPromptOpen && !playing && !audioEnded && !closedElsewhere ? <button className="ft-control-btn" type="button" disabled={!nonRoomTabGuard.canEdit} onClick={startAudio}>{playbackStarted ? 'Resume' : '▶ Play'}</button> : null}
            <label>Volume <input aria-label="Volume" type="range" min="0" max="100" value={Math.round(volume * 100)} onChange={(event) => { const next = Math.min(1, Math.max(0, Number(event.target.value) / 100)); if (audioRef.current) audioRef.current.volume = next; setVolume(next); }} /></label>
            <label className="listening-next-text-size"><span>Text size</span> <select value={textSize} onChange={(event) => changeTextSize(event.target.value)}>
              <option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option>
            </select></label>
          </div>
          {audioElement}
        </section>
        <ExamImageProvider {...imageRoom} scope={`${imageScope}:${activeSection}`}><div className="ielts-test-paper" id="listening-paper" onFocusCapture={(event) => {
          if (jumpFocusRef.current) return;
          const target = (event.target as HTMLElement).closest<HTMLElement>('[data-q-num]');
          const qNum = Number(target?.dataset.qNum || 0);
          if (qNum) setCurrentQuestion(qNum);
        }}>{sections.filter((section: any) => Number(section.section_num) === activeSection).map((section: any) => <section className="ielts-section" key={section.section_num}>
          <div className="ielts-section-label">PART {section.section_num}</div><h2 className="ielts-section-title">{questionRange(section)}</h2>
          {(section.exercises || []).map((exercise: any, index: number) => <Exercise key={exercise.id || index} exercise={exercise} answers={answers} saveStates={saveStates} disabled={nonRoomLocked} onAnswer={updateAnswer} />)}
        </section>)}</div></ExamImageProvider>
        <footer className="listening-next-palette" role="navigation" aria-label="Question palette">
          <div className="listening-next-palette-groups">{sections.map((section: any) => {
            const sectionNum = Number(section.section_num);
            const sectionQuestions = questionsForSection(section);
            return <div className={`listening-next-palette-group${sectionNum === activeSection ? ' is-active' : ''}`} key={sectionNum}>
              <button className="listening-next-palette-label" type="button" aria-expanded={sectionNum === activeSection} aria-controls={`listening-part-${sectionNum}-numbers`} onClick={() => { const first = Number(sectionQuestions[0]?.q_num || 0); if (first) jumpToQuestion(first); }}><strong>Part {sectionNum}</strong><span>{sectionQuestions.filter((question: any) => answers.has(Number(question.q_num))).length} / {sectionQuestions.length}</span></button>
              <div id={`listening-part-${sectionNum}-numbers`} hidden={sectionNum !== activeSection}>{sectionQuestions.map((question: any) => {
                const qNum = Number(question.q_num);
                return <button className={`progress-square${answers.has(qNum) ? ' answered' : ''}${qNum === currentQuestion ? ' current' : ''}${reviewQuestions.has(qNum) ? ' is-review' : ''}${saveStates.has(qNum) ? ' is-unsaved' : ''}${saveStates.get(qNum) === 'failed' ? ' is-save-failed' : ''}`} type="button" key={qNum} aria-current={qNum === currentQuestion ? 'step' : undefined} aria-label={`Question ${qNum}${answers.has(qNum) ? ', answered' : ', unanswered'}${reviewQuestions.has(qNum) ? ', marked for review' : ''}`} onClick={(event) => jumpToQuestion(qNum, questionFocusMode(event))}>{qNum}</button>;
              })}</div>
            </div>;
          })}</div>
          {closedElsewhere ? (
            <div className="ft-nothing-saved" role="alert" data-closed-elsewhere>
              <span>{closedElsewhere.message}</span>
              {closedElsewhere.resultsHref ? (
                <a className="listening-next-nav-btn" href={closedElsewhere.resultsHref} style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', marginLeft: 8 }}>View results</a>
              ) : !params?.mockEmbed ? (
                <a className="listening-next-nav-btn" href={backHref} style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', marginLeft: 8 }}>Back</a>
              ) : null}
            </div>
          ) : null}
          {!closedElsewhere && nothingSavedVisible ? <p className="ft-nothing-saved" id="ft-nothing-saved" role="alert" aria-live="assertive">⚠ MÁY CHỦ CHƯA NHẬN ĐƯỢC CÂU TRẢ LỜI NÀO của bạn. Nếu để nguyên, bài này sẽ bị chấm 0. BÁO GIÁM THỊ NGAY và đừng đóng tab. <button className="ft-unsaved-retry" type="button" onClick={resendEverything}>Gửi lại toàn bộ</button></p> : null}
          {!closedElsewhere && submitBlocked ? <p className="ft-nothing-saved" role="alert">{submitBlocked}</p> : null}
          <div className="listening-next-submit-row"><button className="listening-next-nav-btn" type="button" disabled={currentQuestion === Number(allQuestions[0]?.question?.q_num)} onClick={(event) => moveQuestion(-1, questionFocusMode(event))}>‹ Previous</button><label className="listening-next-review"><input type="checkbox" checked={currentQuestion != null && reviewQuestions.has(currentQuestion)} disabled={nonRoomLocked || currentQuestion == null || phase !== 'inprogress' || (!params?.adminPreview && !flagApi.ready)} onChange={() => { if (currentQuestion != null) toggleFlag(currentQuestion); }} /> Review</label>{/* Keeps its size with or without the message, so a save moves nothing. */}<div className="listening-next-save-slot">{!closedElsewhere && saveStates.size ? <p className={marksFailed && !unsavedFailed && !unsavedRetrying ? 'vh' : `ft-unsaved-note${unsavedFailed ? ' is-failed' : ''}`} role="status">{unsavedPending ? `Saving ${unsavedPending} answers. ` : ''}{unsavedRetrying ? `Retrying ${unsavedRetrying} answers. ` : ''}{unsavedFailed ? `${unsavedFailed} answers have not been saved to the server.` : 'Keep this tab open until saving finishes.'}{unsavedFailed ? <button className="ft-unsaved-retry" type="button" onClick={() => coordinatorRef.current?.retryFailed?.()}>Retry</button> : null}</p> : null}{!params?.adminPreview && !closedElsewhere ? <AttemptReviewFlagStatus ready={flagApi.ready} states={flagApi.states} error={flagApi.error} onRetry={flagApi.retry} slot={unsavedFailed || unsavedRetrying ? 'behind' : 'free'} /> : null}</div><button className="listening-next-nav-btn" type="button" disabled={currentQuestion === Number(allQuestions.at(-1)?.question?.q_num)} onClick={(event) => moveQuestion(1, questionFocusMode(event))}>Next ›</button>{params?.adminPreview ? <a className="btn-submit-final" href={`/listening/review?admin_test_id=${encodeURIComponent(testData.id)}`}>Review answers</a> : !closedElsewhere && !params?.mockEmbed ? <button className="btn-submit-final" id="btn-submit" type="button" disabled={phase === 'submitting' || !nonRoomTabGuard.canEdit} onClick={() => { if (nonRoomTabGuard.canSubmit()) setSubmitOpen(true); }}>{phase === 'submitting' ? 'Submitting…' : 'Submit answers'}</button> : null}</div>
        </footer>
      </> : null}
      {phase === 'sealed' ? <section className="ft-prestart"><p>Listening answers collected. Waiting for the next section…</p></section> : null}
    </main>
    {audioPromptOpen && nonRoomTabGuard.canEdit ? <div className="listening-next-modal listening-next-audio-prompt" role="dialog" aria-modal="true" aria-labelledby="listening-audio-title"><div className="listening-next-modal-backdrop" /><section ref={audioDialogRef} className="listening-next-modal-panel" tabIndex={-1}><div className="listening-next-audio-icon" aria-hidden="true">◉</div><h2 id="listening-audio-title">Check your headphones</h2><p>When you press Play, the recording starts immediately. You cannot pause, rewind or play it again.</p><button ref={audioPlayRef} className="ft-control-btn" type="button" onClick={() => void startAudio()}>▶ Play</button></section></div> : null}
    {submitOpen && !params?.adminPreview && nonRoomTabGuard.canEdit ? <div className="listening-next-modal" role="dialog" aria-modal="true" aria-labelledby="listening-submit-title"><button className="listening-next-modal-backdrop" aria-label="Close" type="button" disabled={phase === 'submitting'} onClick={() => setSubmitOpen(false)} /><section ref={submitDialogRef} className="listening-next-modal-panel" tabIndex={-1}><h2 id="listening-submit-title">Submit answers?</h2><p>{answers.size < total ? `You have ${total - answers.size} unanswered questions out of ${total}.` : `You have answered all ${total} questions.`}</p><div className="listening-next-actions"><button ref={submitCancelRef} className="ft-control-btn ghost" type="button" disabled={phase === 'submitting'} onClick={() => setSubmitOpen(false)}>Return to test</button><button className="ft-control-btn" type="button" disabled={phase === 'submitting' || !nonRoomTabGuard.canEdit} onClick={() => void submit()}>Submit answers</button></div></section></div> : null}
  </>;
}
