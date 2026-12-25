'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

import { ClassLateNote } from '@/components/learner/class-late-note';
import { useAuth } from '@/lib/auth/auth-provider';
import { WebExplanationPanel } from '@/components/web-explanation-panel';
import {
  listeningBandLabel,
  listeningReviewAnswerState,
  listeningReviewBackTarget,
  listeningReviewClipClock,
  listeningReviewDataMismatchMessage,
  listeningReviewDictationSection,
  listeningReviewMatchesFilter,
  listeningReviewNearMiss,
  listeningReviewParams,
  listeningReviewRequestedOrigin,
  listeningReviewSection,
  listeningReviewTotals,
  listeningReviewWrongScopeCopy,
  listeningSkillPracticeHref,
  listeningSkillsPrimaryHref,
  listeningSkillsToPractise,
  listeningTranscriptDisplayText,
  listeningTranscriptParagraphs,
  listeningTrapPracticeLink,
  normalizeListeningReview,
} from '@/lib/listening-review-model.mjs';
import { dictationOrigin } from '@/lib/listening-dictation-controller.mjs';
import {
  fetchListeningReviewNextSteps,
  type ListeningReviewNextSteps,
} from '@/lib/next-library-item.mjs';
import { useClassReviewNextStep } from '@/lib/class-review-next';
import {
  listeningHideQuestionMarkers,
  listeningRecheckPath,
  listeningRetryHides,
  listeningRetryOffered,
  listeningRetryProgress,
  listeningRetryProgressLabel,
  listeningRetryResult,
} from '@/lib/listening-review-retry-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import {
  ReviewAnswerChoiceText,
  ReviewContextNotice,
  ReviewQuestionContext,
  reviewExplanationUnavailableReason,
} from '@/components/review-attempt-context';
import { isReviewCaptureRequired, reviewCaptureEnvelope } from '@/lib/review-capture-model.mjs';
import { MockPostTestCapture, type CaptureEnvelope } from '@/components/mock-post-test-capture';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { onlyWrongFromSearch, withOnlyWrong } from '@/lib/review-v2-model.mjs';
import { useReviewV2 } from '@/components/review-v2/review-v2-context';
import { ReviewNote, ReviewNotesLeaveGuard, useReviewNotes } from '@/components/review-v2/review-note';
import { measureStrip } from '@/components/review-v2/measure-strip';
import { scrollToSource, sourceToTop } from '@/components/review-v2/scroll-to-source';
import { ReviewPaneSwitch, ReviewV2Head, type ReviewPane } from '@/components/review-v2/review-v2-head';
import {
  extractReviewContextSentence,
  hasAnyReviewVocab,
  parseReviewVocabEntry,
  splitReviewVocabRows,
} from '@/lib/review-vocab-save.mjs';
import { useReviewVocabBank, type ReviewVocabBankController } from '@/lib/use-review-vocab-bank';
import { ReviewVocabSaveButton } from '@/components/review-vocab-save';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { postBrowserJsonAtWith } from '@/lib/browser-api';
import { learnerPaperTitle } from '@/lib/learner-paper-title.mjs';

type Phase = 'loading' | 'ready' | 'capture' | 'empty' | 'error';

const NOT_FOUND_MESSAGE = 'Không tìm thấy bài làm để chữa.';
const NO_QUESTION_MESSAGE = 'Bài làm này chưa có câu nào để chữa.';
type Filter = 'wrong' | 'blank' | 'all' | 'correct';
type AudioPlayerElement = HTMLElement & { seekTo?(seconds: number): void; getCurrentTime?(): number };

const K_LABELS: Record<string, string> = {
  K1: 'Nghe số / ngày / đánh vần (numbers, dates, spelling, prices, phone)',
  K2: 'Nhận diện paraphrase (synonym / đổi cấu trúc câu)',
  K3: 'Bám signpost / chuyển ý (however, actually, in fact)',
  K4: 'Theo dõi self-correction & number-correction (nói rồi sửa)',
  K5: 'Phân biệt detail vs gist (chi tiết vs ý chính)',
  K6: 'Suy luận / hàm ý (inference)',
  K7: 'Thái độ / quan điểm / cảm xúc người nói (attitude / opinion)',
  K8: 'Map / không gian (vị trí, hướng, plan labelling)',
};

function statusOf(error: unknown) {
  return Number((error as { status?: unknown })?.status || 0);
}

function clock(raw: unknown) {
  const seconds = Math.max(0, Math.floor(Number(raw) || 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function hasVietnamese(value: unknown) {
  // A borrowed word such as “café” does not make an English paragraph Vietnamese.
  return /[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/i
    .test(String(value ?? '').replace(/\bcafés?(?=\s|[.,;:!?)]|$)/gi, 'cafe'));
}

function inlineNodes(value: unknown): ReactNode[] {
  return String(value ?? '').split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g).filter(Boolean)
    .map((part, index) => {
      if (part.startsWith('`') && part.endsWith('`')) {
        return <code className="lr-code" key={`${index}-${part}`}>{part.slice(1, -1)}</code>;
      }
      if (part.startsWith('**') && part.endsWith('**')) {
        return <strong key={`${index}-${part}`}>{part.slice(2, -2)}</strong>;
      }
      if (part.startsWith('*') && part.endsWith('*')) {
        return <em key={`${index}-${part}`}>{part.slice(1, -1)}</em>;
      }
      return <span key={`${index}-${part}`}>{part}</span>;
    });
}

function SolutionSection({ label, className = '', children }: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  if (children === null || children === undefined || children === '') return null;
  return <section className={`lr-sol__sec ${className}`.trim()}>
    <div className="lr-sol__label">{label}</div>
    <div className="lr-sol__text">{children}</div>
  </section>;
}

function WhyCorrect({ value }: { value: unknown }) {
  const paragraphs = String(value ?? '').replace(/```/g, '')
    .replace(/_\(From answer key notes\):_/gi, '').trim()
    .split(/\n\s*\n/).map((row) => row.trim()).filter(Boolean);
  if (!paragraphs.length) return null;
  return <>{paragraphs.map((paragraph, index) => {
    const vi = hasVietnamese(paragraph);
    const rows = paragraph.split(/\n+/).map((row) => row.trim().replace(/^[-•]\s*/, '')).filter(Boolean);
    return <div className={`lr-why lr-why--${vi ? 'vi' : 'en'}`} key={`${index}-${paragraph}`}>
      <span className="lr-why__lang">{vi ? 'VN' : 'EN'}</span>
      {rows.length > 1
        ? <ul className="lr-sol__bullets">{rows.map((row) => <li key={row}>{inlineNodes(row)}</li>)}</ul>
        : inlineNodes(paragraph)}
    </div>;
  })}</>;
}

function speakerMap(raw: string) {
  const codes: string[] = [];
  for (const line of raw.split(/\n/)) {
    const match = /^\s*\[([^\]]+)\]\s*$/.exec(line.trim());
    if (match && /^[MF]\b/.test(match[1]) && !codes.includes(match[1])) codes.push(match[1]);
  }
  const groups: Record<string, string[]> = { Man: [], Woman: [] };
  codes.forEach((code) => groups[code.startsWith('F') ? 'Woman' : 'Man'].push(code));
  const map: Record<string, string> = {};
  Object.entries(groups).forEach(([gender, values]) => values.forEach((code, index) => {
    map[code] = values.length > 1 ? `${gender} ${index + 1}` : gender;
  }));
  return map;
}

function ScriptBlock({ value, hideMarkers = false }: { value: unknown; hideMarkers?: boolean }) {
  const raw = String(value ?? '').replace(/```/g, '').trim();
  const source = hideMarkers ? listeningHideQuestionMarkers(raw) : raw;
  const speakers = speakerMap(source);
  const rows = source.split(/\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const only = /^\[([^\]]+)\]$/.exec(line);
    if (only && speakers[only[1]]) return { speaker: speakers[only[1]], parts: [] as ReactNode[] };
    const stripped = listeningTranscriptDisplayText(line, true).trim();
    const parts = stripped.split(/(\[stress:[^\]]+\]|\(Q\d+\))/g).filter(Boolean).map((part, index) => {
      const stress = /^\[stress:([^\]]+)\]$/.exec(part);
      if (stress) return <strong className="lr-stress" key={`${index}-${part}`}>{stress[1].trim()}</strong>;
      if (/^\(Q\d+\)$/.test(part)) return <span className="lr-qmark" key={`${index}-${part}`}>{part}</span>;
      return <span key={`${index}-${part}`}>{part}</span>;
    });
    return { speaker: '', parts };
  });
  return <>{rows.map((row, index) => row.speaker
    ? <span className="lr-tx-speaker" key={`${index}-${row.speaker}`}>{row.speaker}:</span>
    : <span className="lr-tx-text" key={index}>{row.parts}{' '}</span>)}</>;
}

function FeedbackCardBridge({ cardRef, topRef, item, attemptId, preview, flagged }: {
  cardRef: React.RefObject<HTMLElement | null>;
  topRef: React.RefObject<HTMLDivElement | null>;
  item: any;
  attemptId: string | null;
  preview: boolean;
  /** LEARNERCORE-0063 FR-109: already flagged by this learner → "Đã báo lỗi". */
  flagged: boolean;
}) {
  useEffect(() => {
    if (preview || !attemptId) return;
    const controller = new AbortController();
    let disposed = false;
    void whenGlobalReady(
      () => typeof window !== 'undefined' && typeof (window as any).AverFeedback?.attachCardFlag === 'function',
      'AverFeedback (Listening review card)',
      { signal: controller.signal },
    ).then((ready) => {
      if (!disposed && !controller.signal.aborted && ready && typeof window !== 'undefined' && cardRef.current && topRef.current) {
        (window as any).AverFeedback.attachCardFlag({
          card: cardRef.current,
          top: topRef.current,
          skill: 'listening',
          attemptId,
          qNum: item.q_num,
          anonId: null,
          flagged,
        });
      }
    });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [attemptId, cardRef, flagged, item.q_num, preview, topRef]);
  return null;
}

function RetryForm({ qNum, onRecheck }: { qNum: number; onRecheck(answer: string): Promise<boolean> }) {
  const [answer, setAnswer] = useState('');
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const inputId = `lr-retry-${qNum}`;
  return <form className="lr-retry" onSubmit={(event) => {
    event.preventDefault();
    const value = answer.trim();
    if (!value || sending) return;
    setSending(true);
    setFailed(false);
    void onRecheck(value).then((ok) => {
      setSending(false);
      if (!ok) setFailed(true);
    });
  }}>
    <label htmlFor={inputId}>Nghe lại rồi gõ đáp án (1 lần)</label>
    <input id={inputId} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={200}
      value={answer} onChange={(event) => setAnswer(event.target.value)} disabled={sending} />
    <button type="submit" className="lr-card__ts" disabled={sending || !answer.trim()}>{sending ? 'Đang kiểm tra…' : 'Kiểm tra'}</button>
    {failed ? <p className="lr-retry__error" role="alert">Chưa kiểm tra được. Bấm "Kiểm tra" để gửi lại.</p> : null}
  </form>;
}

const LISTENING_RECHECK_CONTRACT = '/api/listening/tests/attempts/{attempt_id}/questions/{q_num}/recheck' as const;

const RETRY_RESULT_COPY: Record<string, string> = {
  correct: 'Nghe lại: ✓ Đúng. Điểm bài làm không đổi.',
  incorrect: 'Nghe lại: ✗ Vẫn chưa đúng. Xem đáp án và lời giải bên dưới.',
  unavailable: 'Câu này không thử lại được. Đáp án và lời giải đã mở.',
};

function QuestionCard({ item, expanded, selected, preview, attemptId, webExplanationAccess, flagged, note, vocabBank, retryHidden = false, retryResult = null, hideMarkers = false, onRecheck, onToggle, onLocate, onListenContinuously, onOpenSharedSolution, getAudioPosition }: {
  item: any;
  /** LIS-REVIEW-RETRY-FIRST-1: answer, solution and hints hidden until one re-try. */
  retryHidden?: boolean;
  retryResult?: string | null;
  hideMarkers?: boolean;
  onRecheck?(answer: string): Promise<boolean>;
  flagged: boolean;
  /** LEARNERCORE-0063 FR-106: the new tree's note box, under the solution. */
  note: ReactNode;
  vocabBank?: ReviewVocabBankController | null;
  expanded: boolean;
  selected: boolean;
  preview: boolean;
  attemptId: string | null;
  webExplanationAccess: unknown;
  onToggle(): void;
  onLocate(): void;
  onListenContinuously(): void;
  onOpenSharedSolution(): void;
  getAudioPosition(): number | null;
}) {
  const v2 = useReviewV2().enabled;
  const cardRef = useRef<HTMLElement | null>(null);
  const topRef = useRef<HTMLDivElement | null>(null);
  const flagRef = useRef<HTMLDivElement | null>(null);
  const solution = item.solution || {};
  const answerState = item.self_check ? 'self_check' : preview ? (item.correct ? 'correct' : 'incorrect') : listeningReviewAnswerState(item);
  const neutral = answerState === 'self_check';
  const nearMiss = !preview && !neutral && !retryHidden && answerState === 'incorrect' ? listeningReviewNearMiss(item) : null;
  const webExplanation = item.self_check ? null : item.web_explanation_object;
  const trapPracticeLink = item.self_check ? null : listeningTrapPracticeLink(item);
  const vocab = splitReviewVocabRows(solution.vocab_focus || solution.vocab);
  const hasSolutionDetail = Boolean(solution.translation_vi || vocab.length || solution.paraphrase
    || solution.why_correct || solution.script || solution.trap || webExplanation);
  const win = item.audio_window;
  const timestamp = win
    ? `${win.section ? `${win.section} · ` : ''}${listeningReviewClipClock(win.start)}–${listeningReviewClipClock(win.end)}`
    : '';
  const keyToggle = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.key === 'Enter' || event.key === ' ') && !(event.target as HTMLElement).closest('button')) {
      event.preventDefault();
      onToggle();
    }
  };

  return <article
    ref={cardRef}
    id={`listening-review-q-${item.q_num}`}
    className={`lr-card is-${answerState}${expanded ? ' is-open' : ''}${selected ? ' is-current' : ''}`}
    data-q={item.q_num}
    data-correct={neutral ? undefined : item.correct ? 'true' : 'false'}
    aria-current={selected ? 'true' : undefined}
  >
    <FeedbackCardBridge cardRef={cardRef} topRef={flagRef} item={item} attemptId={attemptId} preview={preview} flagged={flagged} />
    <div className="lr-card__toolbar">
      <div
        ref={topRef}
        className="lr-card__top"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest('button, a')) onToggle();
        }}
        onKeyDown={keyToggle}
      >
        <span className="lr-card__num">Câu {item.q_num}</span>
        {!preview || item.self_check ? <span className="lr-card__verdict">{answerState === 'self_check' ? 'Tự đối chiếu' : answerState === 'correct' ? '✓ Đúng' : answerState === 'unanswered' ? 'Bỏ trống' : '✗ Sai'}</span> : null}
        {retryHidden ? null : <span className="lr-card__toggle">{expanded ? 'Ẩn lời giải' : 'Xem lời giải'} ▸</span>}
      </div>
      {v2 ? null : <div ref={flagRef} className="lr-card__flag" />}
    </div>
    {item.question_type === 'keep_change'
      ? <div className="lr-card__prompt"><strong>Giá trị in sẵn: </strong>{inlineNodes(item.printed_value)}</div>
      : item.prompt ? <div className="lr-card__prompt">{inlineNodes(item.prompt)}</div> : null}
    {/* Without a solution the options/context are the only help, so they are always shown (RV-02). */}
    {expanded || selected || !hasSolutionDetail || retryHidden ? <ReviewQuestionContext value={item.question_context} prompt={item.prompt} /> : null}
    <div className="lr-card__answers">
      {!preview ? <div className="lr-card__ans is-user"><span>Bạn:</span> <code>{item.user_answer || '—'}</code>
        <ReviewAnswerChoiceText className="lr-card__ans-text" context={item.question_context} answer={item.user_answer} /></div> : null}
      {retryHidden ? null : <div className={`lr-card__ans${neutral ? '' : ' is-correct'}`}><span>{neutral ? 'Đáp án tham khảo:' : 'Đáp án:'}</span> <code>{webExplanation ? 'Mở theo các bước sửa bài bên dưới' : item.unordered_answer_group ? `{${item.unordered_answer_group.accepted_answers.join(', ')}}` : item.expected || '—'}</code>
        {(() => {
          if (!neutral || webExplanation || item.unordered_answer_group || !item.expected) return null;
          const alts = [...new Set<string>((item.alternatives ?? []).filter((alt: string) => Boolean(alt) && alt !== item.expected))];
          return alts.length ? <>{' hoặc '}<small>{alts.join(' hoặc ')}</small></> : null;
        })()}
        {!webExplanation ? <ReviewAnswerChoiceText className="lr-card__ans-text" context={item.question_context}
          answer={item.unordered_answer_group ? item.unordered_answer_group.accepted_answers.join(', ') : item.expected} /> : null}</div>}
    </div>
    {retryHidden && onRecheck ? <RetryForm qNum={item.q_num} onRecheck={onRecheck} /> : null}
    {retryResult ? <p className={`lr-retry__result is-${retryResult}`} role="status">{RETRY_RESULT_COPY[retryResult]}</p> : null}
    {!preview && answerState === 'correct' && item.accepted_form === true ? <p className="lr-card__accepted-form" role="note" style={{
      margin: 'var(--av-space-2) 0 0',
      color: 'var(--av-text-secondary)',
      fontSize: 'var(--av-fs-xs)',
      lineHeight: 'var(--av-lh-normal)',
    }}>Cách viết của bạn khác đáp án mẫu nhưng vẫn được tính đúng.</p> : null}
    {nearMiss ? <p className="lr-card__near-miss" role="note" style={{
      margin: 'var(--av-space-2) 0 0',
      padding: 'var(--av-space-2) var(--av-space-3)',
      border: '1px solid var(--av-warning)',
      borderRadius: 'var(--av-radius-md)',
      background: 'var(--av-warning-soft)',
      color: 'var(--av-text-primary)',
      fontSize: 'var(--av-fs-xs)',
      lineHeight: 'var(--av-lh-normal)',
    }}>{nearMiss === 'one_letter'
      ? <><strong>Gần giống đáp án.</strong> Câu này chưa khớp đáp án của bài trên web.</>
      : <><strong>Viết gần giống đáp án (lệch 1 chữ cái)</strong> · IELTS vẫn tính sai.</>}</p> : null}
    {item.unordered_answer_group && !webExplanation ? <p className="lr-sol__group">Câu {item.unordered_answer_group.question_numbers.join('–')}: chọn đủ {item.unordered_answer_group.accepted_answers.length} chữ cái khác nhau; chấp nhận mọi thứ tự.</p> : null}
    {win ? <div className="lr-card__tsrow"><button type="button" className="lr-card__ts" onClick={onLocate}><span aria-hidden="true">▶</span> Nghe đoạn {timestamp}</button><button type="button" className="lr-card__ts" onClick={onListenContinuously}>Nghe tiếp từ {clock(win.start)}</button></div> : null}
    {retryHidden ? null : <div className="lr-card__detail" hidden={!expanded}>
      {item.solution_group ? <p className="lr-sol__group">{item.solution_group.own_solution
        ? `Lời giải chung cho câu ${item.solution_group.question_numbers.join(', ')} nằm ở Câu ${item.solution_group.source_question_number}; dưới đây là phần riêng của câu ${item.q_num}.`
        : `Lời giải chung cho câu ${item.solution_group.question_numbers.join(', ')}.`}
        {item.solution_group.source_question_number !== item.q_num ? <> <button type="button" className="lr-card__ts lr-sol__group-link" onClick={onOpenSharedSolution}>Mở Câu {item.solution_group.source_question_number}</button></> : null}</p> : null}
      {webExplanation && expanded
        ? <WebExplanationPanel
            object={webExplanation}
            skill="listening"
            attemptId={attemptId}
            questionNumber={Number(item.q_num)}
            persistenceEnabled={!preview && Boolean(attemptId)}
            onReplayAudio={onLocate}
            replayWindow={win}
            getAudioPosition={getAudioPosition}
            correctionRequired={item.correct === false}
            vocabBank={vocabBank}
            script={hideMarkers ? listeningHideQuestionMarkers(solution.script) : solution.script}
            trapPracticeLink={trapPracticeLink}
          />
        : hasSolutionDetail ? <>
        <SolutionSection label="Dịch đoạn chứa đáp án">{solution.translation_vi ? <p>{inlineNodes(solution.translation_vi)}</p> : null}</SolutionSection>
        <SolutionSection label="Từ vựng">{vocab.length ? <ul className="lr-sol__bullets">{vocab.map((row, index) => {
          const entry = parseReviewVocabEntry(row);
          const rowContext = extractReviewContextSentence(entry.headword, { script: solution.script });
          return <li key={`${index}-${row}`} className={vocabBank && entry.headword ? 'lr-sol__vocab-row' : undefined}>
            <span>{inlineNodes(row)}</span>
            <ReviewVocabSaveButton
              key={`${entry.headword}-${rowContext || ''}`}
              bank={vocabBank}
              entry={entry}
              contextSentence={rowContext}
            />
          </li>;
        })}</ul> : null}</SolutionSection>
        <SolutionSection label="Paraphrase">{solution.paraphrase ? <p>{inlineNodes(solution.paraphrase)}</p> : null}</SolutionSection>
        <SolutionSection label="Vì sao đúng">{solution.why_correct ? <WhyCorrect value={solution.why_correct} /> : null}</SolutionSection>
        <SolutionSection label="Script" className="lr-sol__sec--script">{solution.script ? <p><ScriptBlock value={solution.script} hideMarkers={hideMarkers} /></p> : null}</SolutionSection>
        <SolutionSection label="Bẫy" className="lr-sol__sec--trap">{solution.trap ? <p>{inlineNodes(solution.trap)}{trapPracticeLink ? <> <a className="lr-trap-link" href={trapPracticeLink.href}>{trapPracticeLink.label}</a></> : null}</p> : null}</SolutionSection>
      </> : <p className="lr-sol__empty">{reviewExplanationUnavailableReason(webExplanationAccess)}</p>}
      {note}
    </div>}
    {/* The new tree puts "Báo lỗi" after the answer, as the sheet draws it. */}
    {v2 ? <div ref={flagRef} className="lr-card__flag" /> : null}
  </article>;
}

/** Centre a transcript line inside its own scroller. `scrollIntoView` would
 * scroll the page too, and on a phone carry the question in hand off screen. */
function scrollLineInPane(line: HTMLElement | null | undefined): void {
  const pane = line?.closest<HTMLElement>('#lr-transcript-pane');
  if (!line || !pane || pane.scrollHeight <= pane.clientHeight || typeof pane.scrollTo !== 'function') return;
  const box = line.getBoundingClientRect();
  pane.scrollTo({
    top: pane.scrollTop + box.top - pane.getBoundingClientRect().top - (pane.clientHeight - box.height) / 2,
    behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
  });
}

/** Ref callback: the fixed bar's height, for the room the page leaves under its last button. */
function measureBottomBar(bar: HTMLElement | null): (() => void) | undefined {
  if (!bar) return undefined;
  const root = document.documentElement;
  const measure = () => root.style.setProperty('--lr-bottombar-h', `${Math.ceil(bar.getBoundingClientRect().height)}px`);
  measure();
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  observer?.observe(bar);
  return () => {
    observer?.disconnect();
    root.style.removeProperty('--lr-bottombar-h');
  };
}

function TranscriptPane({ sections, activeSection, activeAnchor, onSection, pane, retrying = false }: {
  sections: any[];
  activeSection: number;
  activeAnchor: number | null;
  onSection(section: number): void;
  pane: ReviewPane;
  /** LIS-REVIEW-RETRY-FIRST-1: folded, and without the "(Q12)" answer markers. */
  retrying?: boolean;
}) {
  const section = sections.find((row) => row.section_num === activeSection) || sections[0];
  const v2 = useReviewV2().enabled;
  const [unfolded, setUnfolded] = useState(false);
  useEffect(() => { if (!retrying) setUnfolded(false); }, [retrying]);
  const paragraphs = useMemo(() => {
    // A pack without a full transcript keeps its extracts inside code fences.
    const raw = String(section?.transcript ?? '').replace(/```/g, '');
    return listeningTranscriptParagraphs(retrying ? listeningHideQuestionMarkers(raw) : raw);
  }, [retrying, section?.transcript]);
  const folded = retrying && !unfolded;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // Before the anchor effect: a located line then scrolls from the top.
  useEffect(() => { if (v2) sourceToTop(bodyRef.current); }, [activeSection, v2]);
  useEffect(() => {
    if (activeAnchor === null || folded) return;
    const line = bodyRef.current?.querySelector<HTMLElement>(`[data-para="${activeAnchor}"]`) ?? null;
    if (v2) scrollToSource(line, { v2, behavior: 'smooth' });
    else scrollLineInPane(line);
    // `pane`: on a phone the column opens after the question was located.
  }, [activeAnchor, activeSection, folded, pane, v2]);
  return <section className="exam-passage" id="lr-transcript-pane" aria-label="Transcript" data-folded={folded || undefined}>
    <div className="lr-section-tabs" role="tablist" aria-label="Chọn section">{sections.map((row) => <button
      type="button"
      role="tab"
      aria-selected={row.section_num === activeSection}
      className={`lr-section-tab${row.section_num === activeSection ? ' is-active' : ''}`}
      onClick={() => onSection(row.section_num)}
      key={row.section_num}
    >Section {row.section_num}</button>)}</div>
    <h2 className="lr-transcript__title">Section {section?.section_num || activeSection}{section?.theme ? ` — ${section.theme}` : ''}</h2>
    {retrying ? <p className="lr-transcript__fold">{folded ? 'Transcript đang thu gọn để bạn nghe lại trước.' : 'Transcript đã mở; dấu số câu đang ẩn.'} <button type="button" className="lr-card__ts" aria-expanded={!folded} aria-controls="lr-transcript-body" onClick={() => setUnfolded((value) => !value)}>{folded ? 'Hiện transcript' : 'Thu transcript'}</button></p> : null}
    <div ref={bodyRef} id="lr-transcript-body" className="lr-transcript__body md-body" hidden={folded}>
      {paragraphs.length ? paragraphs.map((paragraph, index) => <p
        className={`lr-tx-line${activeAnchor === index ? ' lr-src-hl' : ''}`}
        data-para={index}
        key={`${index}-${paragraph.speaker}-${paragraph.text}`}
      >{paragraph.speaker ? <span className="lr-tx-speaker">{paragraph.speaker}:</span> : null}<span className="lr-tx-text">{paragraph.text}</span></p>)
        : <p className="lr-tx-empty">Chưa có transcript cho section này.</p>}
    </div>
  </section>;
}

function listeningReviewDataUrl(params: ReturnType<typeof listeningReviewParams> | null): string | undefined {
  if (!params || (!params.adminTestId && !params.attemptId)) return undefined;
  return params.adminTestId
    ? `/admin/listening/tests/${encodeURIComponent(params.adminTestId)}/preview`
    : `/api/listening/tests/attempts/${encodeURIComponent(params.attemptId!)}/review`;
}

export function ListeningReviewWorkspace() {
  const { status, user } = useAuth();
  const v2 = useReviewV2().enabled;
  // New tree, phone only: which column shows (CSS ignores it from 768px).
  const [pane, setPane] = useState<ReviewPane>('questions');
  const [reloadToken, setReloadToken] = useState(0);
  /** The confidence step this attempt still owes, bound to the account it was sent to. */
  const [capture, setCapture] = useState<{ ownerKey: string; envelope: CaptureEnvelope } | null>(null);
  const [params, setParams] = useState<ReturnType<typeof listeningReviewParams> | null>(null);
  const [explicitOrigin, setExplicitOrigin] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState('');
  // Only a failure that loading again can fix offers "Thử lại".
  const [canRetry, setCanRetry] = useState(false);
  // LIS-REVIEW-EMPTY-COPY-1: a real attempt with no question is not "not found".
  const [emptyMessage, setEmptyMessage] = useState(NOT_FOUND_MESSAGE);
  const [snapshot, setSnapshot] = useState<{ ownerKey: string; data: any } | null>(null);
  const [activeSection, setActiveSection] = useState(1);
  const [activeAnchor, setActiveAnchor] = useState<number | null>(null);
  const [currentQuestion, setCurrentQuestion] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [filter, setFilter] = useState<Filter>('all');
  const [nextSteps, setNextSteps] = useState<ListeningReviewNextSteps>({ retry: null, next: null, error: false });
  const [nextStepsRetryCount, setNextStepsRetryCount] = useState(0);
  const [retryOn, setRetryOn] = useState(false);
  // Results belong to one attempt + viewer (ownerKey); a late answer for an
  // earlier load is dropped, never shown on the next one.
  const [retryStore, setRetryStore] = useState<{ owner: string | null; results: Map<number, string> }>(
    () => ({ owner: null, results: new Map() }));
  const audioRef = useRef<AudioPlayerElement | null>(null);
  const surveyRef = useRef<HTMLDivElement | null>(null);
  const requestRef = useRef(0);

  useEffect(() => {
    setParams(listeningReviewParams(window.location.search));
    setExplicitOrigin(listeningReviewRequestedOrigin(window.location.search));
  }, []);
  useEffect(() => {
    const previous = document.body.dataset.textSize;
    document.body.dataset.textSize = 'medium';
    return () => {
      if (previous === undefined) delete document.body.dataset.textSize;
      else document.body.dataset.textSize = previous;
    };
  }, []);

  const ownerKey = params
    ? `${params.adminTestId || params.attemptId || 'missing'}:user:${user?.id || 'none'}`
    : null;
  const data = snapshot && snapshot.ownerKey === ownerKey ? snapshot.data : null;
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;
  const back = useMemo(() => listeningReviewBackTarget(params), [params]);
  const reviewDataUrl = listeningReviewDataUrl(params);

  useEffect(() => {
    if (!params) return;
    if (!params.attemptId && !params.adminTestId) {
      // G02-T11: a review link without its attempt goes back to Listening.
      leaveForParent('/listening');
      return;
    }
    if (status === 'initial-loading') return;
    if (status === 'signed-out') {
      setSnapshot(null);
      window.location.replace('/login');
      return;
    }

    const requestId = ++requestRef.current;
    const controller = new AbortController();
    setSnapshot(null);
    setExpanded(new Set());
    setRetryOn(false);
    setRetryStore({ owner: null, results: new Map() });
    setActiveAnchor(null);
    setCapture(null);
    setError('');
    setPhase('loading');
    void (async () => {
      try {
        const ready = await whenGlobalReady(
          () => typeof window !== 'undefined' && Boolean(window.api?.getWith),
          'window.api (Listening review)',
          { signal: controller.signal },
        );
        if (requestRef.current !== requestId || controller.signal.aborted) return;
        if (!ready) throw new Error('Không thể kết nối lớp dữ liệu.');
        const path = reviewDataUrl!;
        const raw = await window.api.getWith(path, undefined, { noRedirect: true, signal: controller.signal });
        const paper = normalizeListeningReview(raw);
        const normalized = params.adminTestId || params.from === 'admin'
          ? paper : { ...paper, title: learnerPaperTitle(paper.title, 'Chữa bài Listening') };
        if (requestRef.current !== requestId || controller.signal.aborted) return;
        if (!params.adminTestId && normalized.attemptId !== params.attemptId) {
          throw new Error('Mã bài làm trong phản hồi không khớp yêu cầu.');
        }
        if (!normalized.review.length || !normalized.sections.length) {
          setEmptyMessage(NO_QUESTION_MESSAGE);
          setPhase('empty');
          return;
        }
        const wrong = normalized.review.filter((item: any) => listeningReviewMatchesFilter(item, 'wrong')).length;
        setSnapshot({ ownerKey: ownerKey!, data: normalized });
        setActiveSection(normalized.sections[0].section_num);
        setCurrentQuestion(normalized.review[0].q_num);
        // New tree (FR-105): the filter follows `?only=wrong`, so a reload keeps it.
        setFilter(normalized.preview ? 'all'
          : v2 ? (onlyWrongFromSearch(window.location.search) ? 'wrong' : 'all')
          : (wrong ? 'wrong' : 'all'));
        setPhase('ready');
      } catch (caught) {
        if (requestRef.current !== requestId || controller.signal.aborted) return;
        const code = statusOf(caught);
        if (code === 401) { window.location.replace('/login'); return; }
        if (code === 404) { setEmptyMessage(NOT_FOUND_MESSAGE); setPhase('empty'); return; }
        const envelope = reviewCaptureEnvelope(caught, params.attemptId);
        if (envelope) { setCapture({ ownerKey: ownerKey!, envelope }); setPhase('capture'); return; }
        // The step is owed but its question list is unusable: not "chưa nộp".
        const brokenCapture = isReviewCaptureRequired(caught);
        const mismatch = listeningReviewDataMismatchMessage(caught, {
          staff: Boolean(params.adminTestId) || params.from === 'admin',
        });
        setCanRetry(!mismatch && code !== 403 && (code !== 409 || brokenCapture));
        if (code === 409 && !brokenCapture) setError('Bài làm này chưa nộp — chưa có chữa bài. Hãy hoàn thành và nộp bài trước.');
        else if (code === 403) setError('Bài làm này không thuộc tài khoản của bạn hoặc kết quả vẫn đang chờ duyệt.');
        else setError(mismatch || 'Không tải được chữa bài. Vui lòng thử lại.');
        setPhase('error');
      }
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey, params, reloadToken, status, user?.id]);

  useEffect(() => {
    document.body.classList.toggle('is-exam-preview', Boolean(data?.preview));
    return () => document.body.classList.remove('is-exam-preview');
  }, [data?.preview]);

  useEffect(() => {
    const host = surveyRef.current;
    if (!host || !data?.attemptId || data.preview) return;
    const controller = new AbortController();
    let disposed = false;
    void whenGlobalReady(
      () => typeof window !== 'undefined' && typeof (window as any).AverFeedback?.mountSurvey === 'function',
      'AverFeedback (Listening review survey)',
      { signal: controller.signal },
    ).then((ready) => {
      if (!disposed && !controller.signal.aborted && ready && typeof window !== 'undefined' && surveyRef.current) {
        (window as any).AverFeedback.mountSurvey(surveyRef.current, {
          skill: 'listening', attemptId: data.attemptId, hasAudio: true,
          anonId: null, qNums: data.review.map((item: any) => item.q_num),
        });
      }
    });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [data]);

  // FR-105: the new tree writes the filter into `?only=wrong` (replace, no history entry).
  useEffect(() => {
    if (!v2 || phase !== 'ready' || data?.preview) return;
    const next = withOnlyWrong(window.location.href, filter === 'wrong');
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [data?.preview, filter, phase, v2]);

  const notesEnabled = v2 && phase === 'ready' && Boolean(data?.attemptId) && !data?.preview;
  const notes = useReviewNotes('listening', notesEnabled ? data!.attemptId : null, notesEnabled,
    user?.id ? ownerKey : null);
  const flaggedSet = useMemo(() => new Set<number>(data?.myFlaggedQNums || []), [data]);
  const hasVocab = useMemo(() => hasAnyReviewVocab(data?.review), [data?.review]);
  const vocabBank = useReviewVocabBank(
    phase === 'ready' && Boolean(data) && !data?.preview && status === 'signed-in' && hasVocab,
    user?.id ?? null,
  );

  // The new tree sits inside LearnerShell, which owns the page's <main> and banner.
  const MainTag = v2 ? 'div' : 'main';
  const totals = useMemo(() => listeningReviewTotals(data?.review), [data]);
  const selfCheckCount = data?.review.filter((item: any) => listeningReviewAnswerState(item) === 'self_check').length || 0;
  const wrongCount = totals.incorrect + totals.unanswered;
  const wrongScopeCopy = useMemo(() => listeningReviewWrongScopeCopy(totals), [totals]);
  const skills = useMemo(() => listeningSkillsToPractise(data?.review, K_LABELS), [data]);
  const skillsPrimaryHref = useMemo(() => listeningSkillsPrimaryHref(skills), [skills]);
  const nearMissCount = useMemo(
    () => (data?.preview ? 0 : (data?.review || []).filter((item: any) => Boolean(listeningReviewNearMiss(item))).length),
    [data],
  );
  const showNextActions = Boolean(
    data
    && !data.preview
    && params
    && !params.adminTestId
    && !params.sittingId
    && params.from !== 'mock'
    && params.from !== 'admin'
    && params.from !== 'my-class',
  );
  // LIS-REVIEW-DICTATION-LINK-1 (D-399): open dictation on this paper, at the
  // section with the most near-misses, through the same admission the test
  // lists use. Only where the learner may move on freely (not mock/class).
  const dictationHref = useMemo(() => {
    if (!showNextActions || !data?.formId || !liveHref({ href: '/listening/dictation/session', today: null })) return null;
    const section = listeningReviewDictationSection(data.review, data.sections);
    const from = dictationOrigin(params?.from);
    return admitCorePlayer('listening_dictation', {
      test_id: data.formId, ...(section ? { section: String(section) } : {}), ...(from ? { from } : {}),
    });
  }, [data, params?.from, showNextActions]);
  const showClassNextActions = Boolean(
    phase === 'ready'
    && data
    && !data.preview
    && params
    && !params.adminTestId
    && !params.sittingId
    && params.from === 'my-class'
    && status !== 'signed-out',
  );
  const classNext = useClassReviewNextStep({
    enabled: showClassNextActions,
    skill: 'listening',
    attemptId: data?.attemptId ?? params?.attemptId ?? null,
    classItemId: data?.classAssignmentItemId ?? params?.classItem ?? null,
    backHref: back.href,
    ownerKey: ownerKey || '',
  });
  const visibleItems = useMemo(() => (data?.review || []).filter((item: any) => listeningReviewMatchesFilter(item, filter)), [data, filter]);
  const retryOffered = useMemo(() => listeningRetryOffered(data), [data]);
  const retrying = retryOffered && retryOn;
  const retryResults = useMemo(
    () => (retryStore.owner !== null && retryStore.owner === ownerKey ? retryStore.results : new Map<number, string>()),
    [ownerKey, retryStore]);
  const retry = useMemo(() => ({ on: retrying, results: retryResults }), [retrying, retryResults]);
  const retryProgress = useMemo(() => listeningRetryProgress(data?.review, retryResults), [data, retryResults]);
  const recheck = useCallback(async (item: any, answer: string) => {
    if (!data?.attemptId || !ownerKey || typeof window === 'undefined' || typeof window.api?.postWith !== 'function') return false;
    const owner = ownerKey;
    let result: string | null;
    try {
      const response = await postBrowserJsonAtWith(LISTENING_RECHECK_CONTRACT,
        listeningRecheckPath(data.attemptId, item.q_num), { user_answer: answer }, { noRedirect: true });
      result = listeningRetryResult(response, null);
    } catch (caught) {
      result = listeningRetryResult(null, caught);
    }
    // The page moved to another attempt or viewer while this was in flight.
    if (ownerKeyRef.current !== owner) return true;
    if (!result) return false;
    const settled = result;
    setRetryStore((previous) => ({
      owner,
      results: new Map(previous.owner === owner ? previous.results : []).set(item.q_num, settled),
    }));
    return true;
  }, [data?.attemptId, ownerKey]);

  useEffect(() => {
    if (phase !== 'ready' || !showNextActions || !data?.testId || !params || status === 'signed-out') {
      setNextSteps({ retry: null, next: null, error: false });
      return;
    }
    if (typeof window === 'undefined' || typeof window.api?.getWith !== 'function') {
      setNextSteps({ retry: null, next: null, error: false });
      return;
    }
    const controller = new AbortController();
    setNextSteps({ retry: null, next: null, error: false });
    void fetchListeningReviewNextSteps({
      fetchPage: (path, signal) => window.api!.getWith(path, undefined, { noRedirect: true, signal }),
      currentCatalogId: data.testId,
      from: explicitOrigin,
      adminPreview: Boolean(params.adminTestId),
      sittingId: params.sittingId,
      signal: controller.signal,
    }).then((resolved) => {
      if (!controller.signal.aborted) setNextSteps(resolved);
    }).catch(() => {
      if (!controller.signal.aborted) setNextSteps({ retry: null, next: null, error: true });
    });
    return () => controller.abort();
  }, [data?.testId, explicitOrigin, nextStepsRetryCount, params, phase, showNextActions, status]);

  const locate = useCallback((item: any, continuously = false) => {
    const win = item.audio_window;
    if (!win) return;
    const section = listeningReviewSection(item);
    if (section && data?.sections.some((row: any) => row.section_num === section)) setActiveSection(section);
    setActiveAnchor(item.transcript_anchor);
    setCurrentQuestion(item.q_num);
    const player = audioRef.current;
    player?.removeAttribute('auto-loop');
    if (continuously) {
      player?.removeAttribute('segment-start');
      player?.removeAttribute('segment-end');
    } else {
      player?.setAttribute('segment-start', String(win.start));
      player?.setAttribute('segment-end', String(win.end));
    }
    player?.seekTo?.(win.start);
  }, [data]);

  const jump = useCallback((item: any) => {
    if (filter !== 'all' && !listeningReviewMatchesFilter(item, filter)) setFilter('all');
    setCurrentQuestion(item.q_num);
    setPane('questions');
    setExpanded((previous) => new Set(previous).add(item.q_num));
    // An open card is taller than the screen can spare: centred, its number and
    // result end up above the top edge. The v2 page leaves room for `start`.
    requestAnimationFrame(() => document.getElementById(`listening-review-q-${item.q_num}`)
      ?.scrollIntoView({ behavior: 'smooth', block: v2 ? 'start' : 'center' }));
  }, [filter, v2]);

  const filterGroup = data && !data.preview ? <div className="lr-filter" role="group" aria-label="Lọc kết quả câu hỏi">{([
            ['wrong', v2 ? 'Chỉ câu sai' : 'Cần xem lại'], ['blank', 'Bỏ trống'], ['all', 'Tất cả'], ['correct', 'Đúng'],
          ] as [Filter, string][]).map(([value, label]) => <button type="button" className={`lr-filter__button${v2 && value === 'wrong' ? ' lr-filter__only-wrong' : ''}${filter === value ? ' is-active' : ''}`} aria-pressed={filter === value} onClick={() => setFilter(v2 && value === 'wrong' && filter === 'wrong' ? 'all' : value)} key={value}>{label}</button>)}</div> : null;
  const retryToggle = retryOffered ?<button type="button" className={`lr-filter__button lr-retry-toggle${retrying ? ' is-active' : ''}`} aria-pressed={retrying} onClick={() => setRetryOn((value) => !value)}>Thử lại câu sai trước</button> : null;
  const skillsPanel = skills.length && filter !== 'correct' && data && !data.preview ? <section className="lr-skills-panel" aria-label="Kỹ năng cần luyện"><div><p className="lr-skills-panel__eyebrow">{wrongScopeCopy?.skillsEyebrow || 'TỪ CÁC CÂU SAI'}</p><h3 className="lr-skills-panel__title">Kỹ năng cần luyện</h3><p className="lr-skills-panel__sub">Ưu tiên kỹ năng xuất hiện nhiều nhất trong bài này.</p></div><div className="lr-skills-panel__chips">{skills.map((skill) => {
      const practiceHref = listeningSkillPracticeHref(skill.code);
      const chipBody = <><span className="lr-skill-chip__code">{skill.code}</span><span className="lr-skill-chip__label">{skill.label}</span><span className="lr-skill-chip__count">×{skill.count}</span></>;
      return practiceHref
        ? <a className="lr-skill-chip lr-skill-chip--link" href={practiceHref} title={skill.label} key={skill.code}>{chipBody}</a>
        : <span className="lr-skill-chip" title={skill.label} key={skill.code}>{chipBody}</span>;
    })}</div><a className="lr-skills-panel__cta" href={skillsPrimaryHref}>Luyện nghe thêm →</a></section> : null;
  const scored = Boolean(data && !data.preview && data.score !== null && data.maxScore > 0);

  // Clearing the error in the same step removes the button, so a second press has nothing to hit.
  const reload = () => { setError(''); setPhase('loading'); setReloadToken((token) => token + 1); };

  const lateNote = data && !data.preview ? <ClassLateNote
    kind="listening"
    attemptId={data.attemptId}
    classWork={Boolean(data.classAssignmentItemId || params?.classItem) || params?.from === 'my-class'}
  /> : null;

  return <>
    <ReviewNotesLeaveGuard notes={notes} />
    {v2 ? <ReviewV2Head
      skill="Listening"
      skillHref="/listening"
      page="Xem lại từng câu"
      title={data?.title || null}
      titleLang="en"
      score={scored ? `Đúng ${data.score} trên ${data.maxScore} câu` : null}
      detail={!data ? null : data.preview
        ? `${data.review.length} câu trong đề · Xem đáp án, transcript và lời giải trước khi xuất bản.`
        : [
          `sai ${totals.incorrect}`,
          `bỏ trống ${totals.unanswered}`,
          selfCheckCount ? `${selfCheckCount} câu tự đối chiếu, không tính` : null,
        ].filter(Boolean).join(' · ')}
      caption={data && !data.preview ? listeningBandLabel(data) : null}
      note={lateNote}
      back={back}
    /> : null}
    <header className="exam-topbar lr-topbar" role={v2 ? undefined : 'banner'}>
      {v2 ? null : <div className="lr-topbar__left"><a className="lr-back" href={back.href}>{back.label}</a><span className="lr-test-label">{data?.title || 'Chữa bài'}</span></div>}
      <div className="lr-topbar__right">
        {data?.preview ? <p className="lr-preview-banner" role="status">XEM TRƯỚC — chưa ai làm bài này. Ô trả lời để trống và không có điểm; đáp án + giải thích là thật.</p> : null}
        {!v2 && data && !data.preview ? <div className="lr-summary" aria-live="polite"><span><small>Ước tính</small>{listeningBandLabel(data)}</span>{data.score !== null && data.maxScore > 0 ? <span><small>Kết quả</small>{data.score}/{data.maxScore} câu</span> : null}</div> : null}
      </div>
    </header>

    {phase === 'loading' ? <MainTag className="exam-state-shell"><p className="exam-state-msg" role="status">Đang tải chữa bài…</p></MainTag> : null}
    {phase === 'empty' ? <MainTag className="exam-state-shell"><div className="listening-review-next-error"><p className="exam-state-msg">{emptyMessage}</p><div className="lr-empty-actions"><a className="lr-next__btn" href={back.href}>{back.label}</a>{back.href !== '/listening' ? <a className="lr-next__btn2" href="/listening">Về trang Listening</a> : null}</div></div></MainTag> : null}
    {phase === 'error' ? <MainTag className="exam-state-shell"><div className="listening-review-next-error" role="alert"><p className="exam-state-msg exam-state-msg--error">{error}</p>
      {canRetry ? <button type="button" className="lr-next__btn2" onClick={reload}>Thử lại</button> : null}
      {v2 ? null : <a href={back.href}>{back.label}</a>}</div></MainTag> : null}

    {phase === 'capture' && capture?.ownerKey === ownerKey ? <MockPostTestCapture
      key={ownerKey}
      skill="listening"
      envelope={capture.envelope}
      embedded={v2}
      completionLabel="Save and view review"
      // Read the review again rather than trust the save's own result payload.
      onComplete={() => { if (ownerKeyRef.current === capture.ownerKey) reload(); }}
    /> : null}

    {phase === 'ready' && data ? <>
      {v2 ? <>
        <div className="rv-filters">{filterGroup}{retryToggle}</div>
        <ReviewPaneSwitch pane={pane} sourceLabel="Lời thoại" onPane={setPane} />
      </> : null}
      <MainTag className="exam-split" data-pane={v2 ? pane : undefined}>
        <TranscriptPane pane={pane} sections={data.sections} activeSection={activeSection} activeAnchor={activeAnchor} retrying={retrying} onSection={(section) => { setActiveSection(section); setActiveAnchor(null); }} />
        <div className="exam-divider" aria-hidden="true" />
        <section className="exam-questions lr-review-pane" aria-label="Chữa từng câu">
          {!data.preview ? <ReviewContextNotice value={data.contextSource} /> : null}
          {v2 ? null : <header className="lr-review-header"><div><p className="lr-review-header__eyebrow">BÀN CHỮA BÀI</p><h1>Nghe lại, nhận ra tín hiệu</h1><p className="lr-review-header__copy">
            {data.preview
              ? `${data.review.length} câu trong đề · Xem đáp án, transcript và lời giải trước khi xuất bản.`
              : `${totals.incorrect} câu sai · ${totals.unanswered} câu bỏ trống · ${totals.correct} câu đúng.${selfCheckCount ? ` ${selfCheckCount} câu tự đối chiếu.` : ''} ${wrongScopeCopy ? wrongScopeCopy.summary : selfCheckCount ? 'Đối chiếu câu trả lời với đáp án tham khảo và lời giải.' : 'Bạn đã trả lời đúng toàn bộ bài này.'}`}
          </p></div>{filterGroup}{retryToggle}</header>}
          {v2 ? null : <div style={{ paddingInline: 'var(--av-space-4)' }}>{lateNote}</div>}
          <div className="lr-review">
            {retrying ? <p className="lr-retry-progress" role="status">{listeningRetryProgressLabel(retryProgress)}. Nghe lại đoạn của câu sai, gõ lại một lần; đáp án và lời giải mở sau đó. Điểm bài làm không đổi.</p> : null}
            {!v2 && !data.preview ? <div className="exam-review-guide" aria-label="Cách chữa bài hiệu quả"><span><b>1</b><span><small>Nghe</small>Đúng đoạn đáp án</span></span><span><b>2</b><span><small>Đối chiếu</small>Transcript và tín hiệu</span></span><span><b>3</b><span><small>Rút kinh nghiệm</small>Paraphrase và bẫy</span></span></div> : null}
            {v2 ? null : skillsPanel}
            {!data.preview && !retrying && nearMissCount > 0 && filter !== 'correct' && filter !== 'blank' ? <p className="lr-near-miss-summary" role="status" style={{
              margin: 0,
              padding: 'var(--av-space-3) var(--av-space-4)',
              border: '1px solid var(--av-warning)',
              borderRadius: 'var(--av-radius-md)',
              background: 'var(--av-warning-soft)',
              color: 'var(--av-text-primary)',
              fontSize: 'var(--av-fs-sm)',
              lineHeight: 'var(--av-lh-normal)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 'var(--av-space-2)',
            }}><span>{nearMissCount} câu viết gần giống đáp án — kiểm lại chính tả và nghe lại</span>{dictationHref ? <a href={dictationHref} style={{
              color: 'var(--av-primary)',
              fontWeight: 'var(--av-fw-semibold)',
              textDecoration: 'underline',
              textUnderlineOffset: '2px',
            }}>Luyện chép chính tả →</a> : null}</p> : null}
            {visibleItems.map((item: any) => <QuestionCard
              item={item}
              expanded={expanded.has(item.q_num)}
              selected={currentQuestion === item.q_num}
              preview={data.preview}
              attemptId={data.attemptId}
              webExplanationAccess={data.webExplanationAccess}
              flagged={flaggedSet.has(item.q_num)}
              vocabBank={vocabBank}
              retryHidden={listeningRetryHides(item, retry)}
              retryResult={retrying ? retryResults.get(item.q_num) ?? null : null}
              hideMarkers={retrying}
              onRecheck={(answer) => recheck(item, answer)}
              note={notesEnabled && (notes.status === 'loading' || notes.status === 'ready')
                ? <ReviewNote skill="listening" attemptId={data.attemptId} qNum={item.q_num} notes={notes} />
                : null}
              onToggle={() => {
                setCurrentQuestion(item.q_num);
                setExpanded((previous) => {
                  const next = new Set(previous);
                  if (next.has(item.q_num)) next.delete(item.q_num); else next.add(item.q_num);
                  return next;
                });
              }}
              onLocate={() => locate(item)}
              onListenContinuously={() => locate(item, true)}
              onOpenSharedSolution={() => {
                const source = data.review.find((row: any) => row.q_num === item.solution_group?.source_question_number);
                if (source) jump(source);
              }}
              getAudioPosition={() => {
                const seconds = audioRef.current?.getCurrentTime?.();
                return Number.isFinite(seconds) ? Number(seconds) : null;
              }}
              key={item.q_num}
            />)}
            {!visibleItems.length ? (v2 && filter === 'wrong' && !wrongCount
              ? <div className="exam-review-empty rv-all-correct" role="status"><p>Bạn đã trả lời đúng toàn bộ bài này.</p><button type="button" className="lr-filter__button" onClick={() => setFilter('all')}>Tất cả</button></div>
              : <p className="exam-review-empty">Không có câu nào trong bộ lọc này.</p>) : null}
            {/* The sheet leads with the questions; what to practise next follows them. */}
            {v2 ? skillsPanel : null}
            <div className="lr-review-feedback" ref={surveyRef} />
            {showNextActions || showClassNextActions ? <section className="lr-next" aria-labelledby="lr-next-title">
              <h2 className="lr-next__title" id="lr-next-title">Làm gì tiếp</h2>
              {showNextActions && nextSteps.error ? <p className="lr-next__error" role="status">Không tải được gợi ý làm lại hoặc đề tiếp. Đáp án đã chấm vẫn xem bình thường ở trên.</p> : null}
              {showClassNextActions && classNext.openError ? <p className="lr-next__error" role="status">{classNext.openError}</p> : null}
              <div className="lr-next__actions">
                {showClassNextActions && classNext.nextExit && classNext.row ? (
                  <button
                    type="button"
                    className="lr-next__btn"
                    disabled={classNext.opening}
                    onClick={() => void classNext.openNext()}
                  >
                    {classNext.opening ? 'Đang mở…' : `Bài giao tiếp theo: ${classNext.nextExit.detail}`}
                  </button>
                ) : null}
                {showNextActions && nextSteps.next ? <a className="lr-next__btn" href={nextSteps.next.href}>Đề tiếp: {nextSteps.next.title}</a> : null}
                {showNextActions && nextSteps.retry ? <a className={nextSteps.next ? 'lr-next__btn2' : 'lr-next__btn'} href={nextSteps.retry.href}>Làm lại đề</a> : null}
                {showNextActions && nextSteps.error ? <button type="button" className="lr-next__btn2" onClick={() => setNextStepsRetryCount((count) => count + 1)}>Thử lại</button> : null}
                <a className="lr-next__btn2" href={back.href}>{showClassNextActions ? 'Về Lớp học của tôi' : back.href === '/listening' ? 'Về trang Listening' : 'Về danh sách đề'}</a>
              </div>
              {showNextActions && nextSteps.retry ? <p className="lr-next__cap">Lượt mới không xoá lượt này; câu trả lời cũ không điền sẵn.</p> : null}
            </section> : null}
          </div>
        </section>
      </MainTag>
      <footer className="lr-bottombar" ref={v2 ? measureStrip : measureBottomBar} role="navigation" aria-label="Phát lại + chọn câu">
        <div className="lr-bottombar__player"><audio-player ref={(node) => { audioRef.current = node as AudioPlayerElement | null; }} compact="" src={data.audioUrl || undefined} duration-hint={data.audioDuration || undefined} refetch-url={reviewDataUrl} media-title={data.title || undefined} /></div>
        <span className="lr-player-label">Bấm mốc thời gian ở mỗi câu để nghe lại đúng đoạn đáp án</span>
        <div className="lr-palette-strip" role="group" aria-label={`${data.review.length} câu — chọn để chữa`}>{data.review.map((item: any, index: number) => {
          const section = listeningReviewSection(item);
          const previousSection = index ? listeningReviewSection(data.review[index - 1]) : null;
          const answerState = listeningReviewAnswerState(item);
          const pending = listeningRetryHides(item, retry);
          const answerLabel = pending ? 'chưa thử lại' : answerState === 'self_check' ? 'Tự đối chiếu' : answerState === 'correct' ? 'đúng' : answerState === 'unanswered' ? 'bỏ trống' : 'sai';
          return <Fragment key={item.q_num}>{index > 0 && section !== null && section !== previousSection ? <span className="lr-palette-sep" aria-hidden="true" /> : null}<button
            type="button"
            className={`lr-nav-q${data.preview ? '' : pending ? ' is-retry-pending' : ` is-${answerState}`}${currentQuestion === item.q_num ? ' is-current' : ''}`}
            aria-current={currentQuestion === item.q_num ? 'true' : undefined}
            aria-label={`Câu ${item.q_num}${data.preview ? ' — xem trước' : ` — ${answerLabel}`}`}
            onClick={() => jump(item)}
          >{item.q_num}</button></Fragment>;
        })}</div>
      </footer>
    </> : null}
  </>;
}
