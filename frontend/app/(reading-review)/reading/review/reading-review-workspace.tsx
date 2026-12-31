'use client';

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';

import { markQuote } from '@/lib/reading-practice-dom.mjs';

import { ClassLateNote } from '@/components/learner/class-late-note';
import { useAuth } from '@/lib/auth/auth-provider';
import { READING_QUESTION_LABELS } from '@/lib/admin-reading-preview-model.mjs';
import { WebExplanationPanel, type EvidenceSelection } from '@/components/web-explanation-panel';
import {
  collectVocabLookupTerms,
  normalizeReadingReview,
  normalizeVocabLookupTerm,
  readingEvidenceMatchesTarget,
  readingKnowledgeHref,
  readingReviewBackTarget,
  readingReviewAnswerStatus,
  readingReviewMatchesFilter,
  readingReviewNextActions,
  readingReviewParams,
  readingReviewPrompt,
  readingReviewSkillRows,
  readingReviewTimeSummary,
  readingReviewTotals,
  readingSkillPracticeHref,
  splitReviewProse,
  splitReviewSteps,
} from '@/lib/reading-review-model.mjs';
import {
  readingRecheckPath,
  readingRetryControl,
  readingRetryHides,
  readingRetryOffered,
  readingRetryProgressLabel,
  readingRetryResult,
} from '@/lib/reading-review-retry-model.mjs';
import { normalizeVocabContextLinks } from '@/lib/vocab-context-links-model.mjs';
import {
  extractReviewContextSentence,
  hasAnyReviewVocab,
  parseReviewVocabEntry,
} from '@/lib/review-vocab-save.mjs';
import { useReviewVocabBank, type ReviewVocabBankController } from '@/lib/use-review-vocab-bank';
import { formatBand } from '@/components/ui/band-score';
import { ReviewVocabSaveButton } from '@/components/review-vocab-save';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { onlyWrongFromSearch, withOnlyWrong } from '@/lib/review-v2-model.mjs';
import { useReviewV2 } from '@/components/review-v2/review-v2-context';
import { ReviewNote, ReviewNotesLeaveGuard, useReviewNotes } from '@/components/review-v2/review-note';
import { measureStrip, revealInRow } from '@/components/review-v2/measure-strip';
import { scrollToSource, sourceToTop } from '@/components/review-v2/scroll-to-source';
import { ReviewPaneSwitch, ReviewV2Head, type ReviewPane } from '@/components/review-v2/review-v2-head';
import {
  ReviewAnswerChoiceText,
  ReviewContextNotice,
  ReviewParagraphSummary,
  ReviewQuestionContext,
  reviewExplanationUnavailableReason,
} from '@/components/review-attempt-context';
import { getBrowserJson, postBrowserJsonAtWith } from '@/lib/browser-api';
import { useClassReviewNextStep } from '@/lib/class-review-next';
import {
  READING_MULTI_WEAK_ERROR_MODEL,
  READING_MULTI_WEAK_TIMEOUT_MS,
  resolveReadingMultiWeakModel,
} from '@/lib/reading-review-multi-weak.mjs';
import { isReviewCaptureRequired, reviewCaptureEnvelope } from '@/lib/review-capture-model.mjs';
import { MockPostTestCapture, type CaptureEnvelope } from '@/components/mock-post-test-capture';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';

import pickStyles from './evidence-pick.module.css';

type Phase = 'loading' | 'ready' | 'capture' | 'empty' | 'error';
type PassageMode = 'original' | 'translation';
type ReviewFilter = 'wrong' | 'blank' | 'all' | 'correct';
type EvidenceTarget = { questionNumber: number; passageOrder: number };
/** What the current text selection is worth as evidence. */
type PickRead = { kind: 'ok'; selection: EvidenceSelection } | { kind: 'long' | 'invalid' | 'none' };
type DiagnosticState =
  | { ownerKey: string; status: 'loading' }
  | { ownerKey: string; status: 'ready'; payload: unknown }
  | { ownerKey: string; status: 'error' };

const QUESTION_TYPE_LABELS: Readonly<Record<string, string>> = READING_QUESTION_LABELS;
const ANSWER_VERDICTS = { correct: '✓ Đúng', incorrect: '✗ Sai', blank: 'Bỏ trống' };
const ANSWER_ARIA_LABELS = { correct: 'đúng', incorrect: 'sai', blank: 'bỏ trống' };

function readingReviewSummaryGuidance(totals: { incorrect: number; blank: number }): string {
  if (totals.incorrect > 0 && totals.blank > 0) {
    return 'Bắt đầu từ câu sai và câu bỏ trống, tự định vị bằng chứng rồi mới mở lời giải.';
  }
  if (totals.incorrect > 0) {
    return 'Bắt đầu từ câu sai, tự định vị bằng chứng rồi mới mở lời giải.';
  }
  if (totals.blank > 0) {
    return 'Bắt đầu từ câu bỏ trống, tự định vị bằng chứng rồi mới mở lời giải.';
  }
  return 'Bạn đã trả lời đúng toàn bộ bài này.';
}

const SKILL_LABELS: Record<string, string> = {
  skimming: 'Đọc lướt ý chính',
  scanning: 'Định vị thông tin',
  detail: 'Chi tiết / số liệu',
  main_idea: 'Ý chính',
  inference: 'Suy luận',
  vocabulary_in_context: 'Từ vựng theo ngữ cảnh',
  reference_cohesion: 'Liên kết & tham chiếu',
  writer_view_TFNG: 'Đối chiếu thông tin (True / False / Not Given)',
  writer_view_YNNG: 'Quan điểm tác giả (Yes / No / Not Given)',
};

const STEP_LABELS: Record<string, string> = {
  locate: 'Định vị thông tin',
  decode_vocab: 'Giải mã từ vựng',
  parse_syntax: 'Phân tích cấu trúc câu',
  eliminate: 'Loại đáp án nhiễu',
  infer: 'Suy luận',
  confirm: 'Chốt đáp án',
};

const KP_ICONS: Record<string, string> = { grammar: 'G', vocab: 'V', skill: 'K' };

function statusOf(error: unknown) {
  return Number((error as { status?: unknown })?.status || 0);
}

function hasStructuredStepper(stepper: any) {
  if (!stepper || !Array.isArray(stepper.steps) || !stepper.steps.length) return false;
  if (stepper.steps.length > 1) return true;
  const step = stepper.steps[0];
  return (step.action && step.action !== 'confirm')
    || (Array.isArray(step.kp_refs) && step.kp_refs.length > 0)
    || step.microcheck != null;
}

function proseNodes(value: unknown): ReactNode[] {
  return String(value ?? '').split(/(`[^`]+`|["“][^"”]+["”]|'[^']+')/g).filter(Boolean).map((part, index) => {
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code className="rr-code" key={`${index}-${part}`}>{part.slice(1, -1)}</code>;
    }
    if ((part.startsWith('"') && part.endsWith('"'))
        || (part.startsWith('“') && part.endsWith('”'))
        || (part.startsWith("'") && part.endsWith("'"))) {
      return <strong key={`${index}-${part}`}>{part}</strong>;
    }
    return <span key={`${index}-${part}`}>{part}</span>;
  });
}

function useMarkdown(markdown: string) {
  const [html, setHtml] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setHtml('');
    void whenGlobalReady(
      () => typeof window !== 'undefined' && typeof window.renderMarkdown === 'function',
      'window.renderMarkdown (Reading review)',
      { signal: controller.signal },
    ).then((ready) => {
      if (!disposed && !controller.signal.aborted && ready && typeof window !== 'undefined' && window.renderMarkdown) {
        setHtml(window.renderMarkdown(markdown || '', { breaks: false }));
      }
    });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [markdown]);
  return html;
}

function KnowledgeChips({ refs, vocabUnits }: { refs: any[] | undefined; vocabUnits?: Record<string, string> }) {
  if (!Array.isArray(refs) || !refs.length) return null;
  return <div className="rr-kp-chips">{refs.filter((ref) => ref?.slug || ref?.title).map((ref, index) => {
    const label = ref.title
      ? String(ref.title)
      : String(ref.slug || '').replace(/-/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
    const icon = KP_ICONS[ref.type] || '•';
    const href = readingKnowledgeHref(ref, { vocabUnits });
    return href
      ? <a href={href} className="rr-kp-link" key={`${ref.type}-${ref.slug || label}-${index}`}>
          <span className="rr-kp-chip">{icon} {label} <span aria-hidden="true">→</span></span>
        </a>
      : <span className="rr-kp-plain" key={`${ref.type}-${ref.slug || label}-${index}`}>
          {icon} {label}{ref.type === 'vocab' ? ' (chưa có bài từ vựng)' : ''}
        </span>;
  })}</div>;
}

function Microcheck({ value, refs, enabled, disabledNote }: {
  value: any;
  refs: any[] | undefined;
  enabled: boolean;
  disabledNote: string | null;
}) {
  const [answer, setAnswer] = useState<string | null>(null);
  const [sendState, setSendState] = useState<'idle' | 'sending' | 'saved' | 'failed'>('idle');
  const options = Array.isArray(value?.options) ? value.options : [];
  if (!value?.prompt || !options.length) return null;
  const canonical = String(value.answer || '');
  const choose = async (letter: string) => {
    if (answer || !enabled) return;
    setAnswer(letter);
    if (!Array.isArray(refs) || !refs.length) return;
    setSendState('sending');
    try {
      await window.api.post('/api/kp/microcheck-answers', {
        answers: refs.map((kp) => ({ kp, correct: letter === canonical })),
      });
      setSendState('saved');
    } catch {
      setSendState('failed');
    }
  };
  return <div className="rr-microcheck" data-mc>
    <p className="rr-microcheck__prompt"><span>Kiểm tra nhanh</span>{String(value.prompt)}</p>
    {options.map((option: any, index: number) => {
      const letter = String.fromCharCode(65 + index);
      const selected = answer === letter;
      const correct = selected && letter === canonical;
      return <button
        type="button"
        data-letter={letter}
        className={`rr-microcheck__option${selected ? (correct ? ' is-correct' : ' is-incorrect') : ''}`}
        disabled={!enabled}
        aria-disabled={Boolean(answer) || !enabled}
        onClick={() => void choose(letter)}
        key={`${letter}-${String(option?.text || option)}`}
      ><b>{letter}.</b> {String(typeof option === 'string' ? option : option?.text || '')}</button>;
    })}
    {!enabled && disabledNote ? <p className="rr-microcheck__note">{disabledNote}</p> : null}
    {answer ? <p className={answer === canonical ? 'rr-microcheck__ok' : 'rr-microcheck__bad'}>
      {answer === canonical ? '✓ Chính xác' : `✗ Chưa đúng — đáp án: ${canonical}`}
      {sendState === 'failed' ? ' · Chưa lưu được tiến độ.' : ''}
    </p> : null}
  </div>;
}

function StructuredStepper({ stepper, microcheckEnabled, microcheckDisabledNote, vocabUnits }: {
  stepper: any;
  microcheckEnabled: boolean;
  microcheckDisabledNote: string | null;
  vocabUnits?: Record<string, string>;
}) {
  return <ol className="rr-stepper">{stepper.steps.map((step: any, index: number) => <li key={`${index}-${step.action}`}>
    <span className="rr-stepper__number">{index + 1}</span>
    <div className="rr-stepper__body">
      <div className="rr-stepper__action">{STEP_LABELS[step.action] || 'Bước'}</div>
      <p>{proseNodes(step.instruction_vi || '')}</p>
      <KnowledgeChips refs={step.kp_refs} vocabUnits={vocabUnits} />
      <Microcheck value={step.microcheck} refs={step.kp_refs} enabled={microcheckEnabled} disabledNote={microcheckDisabledNote} />
    </div>
  </li>)}</ol>;
}

function SolutionSection({ label, className = '', children }: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  if (children === null || children === undefined || children === '') return null;
  return <section className={`rr-sol__sec ${className}`.trim()}>
    <div className="rr-sol__label">{label}</div>
    <div className="rr-sol__text">{children}</div>
  </section>;
}

function VocabList({
  rows,
  vocabBank,
  sourceExcerpt,
}: {
  rows: unknown[];
  vocabBank?: ReviewVocabBankController | null;
  sourceExcerpt?: unknown;
}) {
  return <dl className="rr-sol__vocab">{rows.map((raw, index) => {
    const parts = String(raw).split(/\s*(?:=|—)\s*/);
    const entry = parseReviewVocabEntry(raw);
    const rowContext = extractReviewContextSentence(entry.headword, { sourceExcerpt });
    return <div className="rr-sol__vocab-row" key={`${index}-${String(raw)}`}>
      <dt>{proseNodes(parts[0] || raw)}</dt>
      {parts.length > 1 ? <dd>{parts.slice(1).join(' — ')}</dd> : null}
      <ReviewVocabSaveButton
        key={`${entry.headword}-${rowContext || ''}`}
        bank={vocabBank}
        entry={entry}
        contextSentence={rowContext}
      />
    </div>;
  })}</dl>;
}

function LegacySteps({ value }: { value: unknown }) {
  const steps = splitReviewSteps(value);
  if (steps.length > 1) {
    return <ol className="rr-sol__steps">{steps.map((step: string, index: number) => <li key={`${index}-${step}`}>{proseNodes(step)}</li>)}</ol>;
  }
  return <p>{proseNodes(value)}</p>;
}

const READING_RECHECK_CONTRACT = '/api/reading/test/attempts/{attempt_id}/questions/{q_num}/recheck' as const;

const RETRY_RESULT_COPY: Record<string, string> = {
  correct: 'Đọc lại: ✓ Đúng. Điểm bài làm không đổi.',
  incorrect: 'Đọc lại: ✗ Vẫn chưa đúng. Xem đáp án bên dưới.',
  unavailable: 'Câu này không thử lại được. Đáp án đã mở.',
};

function RetryForm({ item, onRecheck }: { item: any; onRecheck(answer: string): Promise<boolean> }) {
  const [answer, setAnswer] = useState('');
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const control = readingRetryControl(item);
  const name = `rr-retry-${item.q_num}`;
  return <form className="rr-retry" onSubmit={(event) => {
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
    {control?.kind === 'choice' ? <fieldset className="rr-retry__choices" disabled={sending}>
      <legend>Đọc lại rồi chọn đáp án (1 lần)</legend>
      {control.choices.map((choice, index) => <label className="rr-retry__choice" key={`${index}-${choice.value}`}>
        <input type="radio" name={name} value={choice.value} checked={answer === choice.value} onChange={() => setAnswer(choice.value)} />
        <span>{choice.label && choice.label !== choice.text ? <><b>{choice.label}</b> {choice.text}</> : choice.text}</span>
      </label>)}
    </fieldset> : <>
      <label htmlFor={name}>Đọc lại rồi gõ đáp án (1 lần)</label>
      <input id={name} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={200}
        value={answer} onChange={(event) => setAnswer(event.target.value)} disabled={sending} />
    </>}
    <button type="submit" className="rr-locate-btn" disabled={sending || !answer.trim()}>{sending ? 'Đang kiểm tra…' : 'Kiểm tra'}</button>
    {failed ? <p className="rr-retry__error" role="alert">Chưa kiểm tra được. Bấm "Kiểm tra" để gửi lại.</p> : null}
  </form>;
}

function QuestionCard({ item, expanded, selected, preview, attemptId, anonId, evidenceSelection, webExplanationAccess, flagged, note, retryHidden, retryResult, onRecheck, onToggle, onLocate, onStartEvidenceSelection, vocabUnits, vocabBank }: {
  item: any;
  expanded: boolean;
  selected: boolean;
  preview: boolean;
  attemptId: string | null;
  anonId: string | null;
  evidenceSelection: EvidenceSelection | null;
  webExplanationAccess: unknown;
  /** FR-109: the caller already flagged this question in this attempt. */
  flagged: boolean;
  /** FR-106: "Ghi chú của bạn" (new tree, signed-in attempt only), else null. */
  note: ReactNode;
  /** READING-REVIEW-RETRY-FIRST-1: answer, solution and note are not rendered until one re-try. */
  retryHidden: boolean;
  retryResult: string | null;
  onRecheck(answer: string): Promise<boolean>;
  onToggle(): void;
  onLocate(excerpt: string): void;
  onStartEvidenceSelection(): void;
  vocabUnits?: Record<string, string>;
  vocabBank?: ReviewVocabBankController | null;
}) {
  const v2 = useReviewV2().enabled;
  const cardRef = useRef<HTMLElement | null>(null);
  const topRef = useRef<HTMLDivElement | null>(null);
  const flagRef = useRef<HTMLDivElement | null>(null);
  const solution = item.solution || {};
  const webExplanation = item.web_explanation_object;
  const structured = hasStructuredStepper(item.stepper);
  const authoredDistractors = Array.isArray(item.stepper?.distractors)
    ? item.stepper.distractors.filter((row: any) => row?.option && row?.why_wrong_vi)
    : [];
  const hasSolution = structured || Boolean(solution.steps || solution.source_excerpt
    || solution.vocab?.length || solution.paraphrase || authoredDistractors.length
    || solution.trap_analysis || solution.tips || item.explanation || webExplanation);
  // While the answer waits for a re-try, the card has nothing to open.
  const hasRich = hasSolution && !retryHidden;
  // The form that held the focus is gone after a re-try: move it to the outcome.
  const resultRef = useRef<HTMLParagraphElement | null>(null);
  const recheckedRef = useRef(false);
  useEffect(() => {
    if (!retryResult || !recheckedRef.current) return;
    recheckedRef.current = false;
    resultRef.current?.focus({ preventScroll: true });
  }, [retryResult]);
  // The re-try form lists the choices itself.
  const questionContext = retryHidden && readingRetryControl(item)?.kind === 'choice' && item.question_context
    ? { ...item.question_context, options: null } : item.question_context;

  useEffect(() => {
    if (preview || !attemptId || !cardRef.current || !flagRef.current) return;
    const controller = new AbortController();
    let disposed = false;
    void whenGlobalReady(
      () => typeof window !== 'undefined' && typeof (window as any).AverFeedback?.attachCardFlag === 'function',
      'AverFeedback (Reading review card)',
      { signal: controller.signal },
    ).then((ready) => {
      if (!disposed && !controller.signal.aborted && ready && typeof window !== 'undefined' && cardRef.current && flagRef.current) {
        (window as any).AverFeedback.attachCardFlag({
          card: cardRef.current,
          top: flagRef.current,
          skill: 'reading',
          attemptId,
          qNum: item.q_num,
          anonId,
          flagged,
        });
      }
    });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [anonId, attemptId, flagged, item.q_num, preview]);

  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.key === 'Enter' || event.key === ' ') && !(event.target as HTMLElement).closest('button')) {
      event.preventDefault();
      onToggle();
    }
  };
  const writerViewSkill = item.skill_tag === 'writer_view_TFNG' || item.skill_tag === 'writer_view_YNNG';
  const skillTag = writerViewSkill && item.question_type === 'yes_no_not_given'
    ? 'writer_view_YNNG'
    : writerViewSkill && item.question_type === 'true_false_not_given' ? 'writer_view_TFNG' : item.skill_tag;
  const skill = solution.skill_name || (skillTag ? SKILL_LABELS[skillTag] || skillTag : '');
  const displayType = item.question_type === 'mcq_single' && item.group === 'grouped_mcq_single'
    ? 'mcq_multi' : item.question_type;
  const typeLabel = QUESTION_TYPE_LABELS[displayType] || displayType;
  const tags = [typeLabel, skill, solution.band != null ? `Band ${solution.band}` : ''].filter(Boolean).join(' · ');
  const prompt = readingReviewPrompt(item);
  const answerStatus = preview ? (item.correct ? 'correct' : 'incorrect') : readingReviewAnswerStatus(item);

  return <article
    ref={cardRef}
    id={`reading-review-q-${item.q_num}`}
    className={`rr-card is-${answerStatus}${expanded ? ' is-open' : ''}${selected ? ' is-current' : ''}`}
    data-q={item.q_num}
    aria-current={selected ? 'true' : undefined}
  >
    <div className="rr-card__toolbar">
      <div
        ref={topRef}
        className="rr-card__top"
        role={hasRich ? 'button' : undefined}
        tabIndex={hasRich ? 0 : undefined}
        aria-expanded={hasRich ? expanded : undefined}
        onClick={(event) => {
          if (hasRich && !(event.target as HTMLElement).closest('button, a')) onToggle();
        }}
        onKeyDown={toggleFromKeyboard}
      >
        <span className="rr-card__num">Câu {item.q_num}</span>
        {!preview ? <span className="rr-card__verdict">{ANSWER_VERDICTS[answerStatus]}</span> : null}
        <span className="rr-card__tag">{tags}</span>
        {hasRich ? <span className="rr-card__toggle">
          <span className="rr-card__toggle-text">{expanded ? 'Ẩn lời giải' : 'Xem lời giải'}</span>
          <span className="rr-card__chevron" aria-hidden="true">▸</span>
        </span> : null}
      </div>
      {v2 ? null : <div ref={flagRef} className="rr-card__flag" />}
    </div>
    {prompt ? <p className="rr-card__prompt">{prompt}</p> : null}
    {/* A card without a solution cannot expand, so its options/context are always shown (RV-02). */}
    {expanded || selected || !hasRich ? <ReviewQuestionContext value={questionContext} /> : <ReviewParagraphSummary value={item.question_context} />}
    {retryHidden ? <RetryForm item={item} onRecheck={(answer) => {
      recheckedRef.current = true;
      return onRecheck(answer);
    }} /> : null}
    {retryResult ? <p ref={resultRef} tabIndex={-1} className={`rr-retry__result is-${retryResult}`} role="status">{RETRY_RESULT_COPY[retryResult]}</p> : null}
    <div className="rr-card__answers">
      {!preview ? <div className="rr-card__ans is-user"><span>Bạn trả lời</span><code>{item.user_answer || '—'}</code>
        <ReviewAnswerChoiceText context={item.question_context} answer={item.user_answer} /></div> : null}
      {retryHidden ? null : <div className="rr-card__ans is-correct"><span>Đáp án</span><code>{webExplanation ? 'Mở theo các bước sửa bài bên dưới' : item.expected || '—'}</code>
        {!webExplanation ? <ReviewAnswerChoiceText context={item.question_context} answer={item.expected} /> : null}</div>}
    </div>
    {!hasSolution && !retryHidden ? <p className="rr-card__nosol" role="note">{reviewExplanationUnavailableReason(webExplanationAccess)}</p> : null}
    {hasRich ? <div className="rr-card__detail" hidden={!expanded}>
      {!webExplanation ? <>
      <SolutionSection label="Các bước ra đáp án" className="rr-sol__sec--steps">
        {structured
          ? <StructuredStepper
              stepper={item.stepper}
              microcheckEnabled={!preview && !anonId}
              microcheckDisabledNote={preview
                ? 'Micro-check không ghi tiến độ trong chế độ xem trước.'
                : anonId ? 'Đăng nhập để làm micro-check và lưu tiến độ.' : null}
              vocabUnits={vocabUnits}
            />
          : solution.steps
            ? <LegacySteps value={solution.steps} />
            : null}
      </SolutionSection>
      <SolutionSection label="Trích đoạn nguồn" className="rr-sol__sec--quote">
        {solution.source_excerpt ? <><blockquote>{proseNodes(solution.source_excerpt)}</blockquote>
          <button type="button" className="rr-locate-btn" onClick={() => onLocate(String(solution.source_excerpt))}>Đến đoạn này trong bài đọc</button></> : null}
      </SolutionSection>
      <SolutionSection label="Từ vựng" className="rr-sol__sec--vocab">
        {Array.isArray(solution.vocab) && solution.vocab.length ? <VocabList rows={solution.vocab} vocabBank={vocabBank} sourceExcerpt={solution.source_excerpt} /> : null}
      </SolutionSection>
      <SolutionSection label="Paraphrase">
        {solution.paraphrase ? <ul className="rr-sol__bullets">{splitReviewProse(solution.paraphrase).map((row: string, index: number) => <li key={`${index}-${row}`}>{proseNodes(row)}</li>)}</ul> : null}
      </SolutionSection>
      <SolutionSection label="Phân tích đáp án nhiễu" className="rr-sol__sec--trap">
        {authoredDistractors.length ? <ul className="rr-distractors">{authoredDistractors.map((row: any, index: number) => <li key={`${index}-${row.option}`}>
          <b>{String(row.option)}.</b> {proseNodes(row.why_wrong_vi)}<KnowledgeChips refs={row.kp_refs} vocabUnits={vocabUnits} />
        </li>)}</ul> : null}
      </SolutionSection>
      <SolutionSection label="Phân tích bẫy & kỹ năng" className="rr-sol__sec--trap">
        {solution.trap_analysis ? <ul className="rr-sol__bullets">{splitReviewProse(solution.trap_analysis).map((row: string, index: number) => <li key={`${index}-${row}`}>{proseNodes(row)}</li>)}</ul> : null}
      </SolutionSection>
      <SolutionSection label="Mẹo làm bài" className="rr-sol__sec--tip">
        {solution.tips ? <ul className="rr-sol__bullets">{splitReviewProse(solution.tips).map((row: string, index: number) => <li key={`${index}-${row}`}>{proseNodes(row)}</li>)}</ul> : null}
      </SolutionSection>
      {!structured && !solution.steps && item.explanation
        ? <SolutionSection label="Lời giải"><p>{proseNodes(item.explanation)}</p></SolutionSection>
        : null}
      </> : null}
      {webExplanation && expanded ? <WebExplanationPanel
        object={webExplanation}
        skill="reading"
        attemptId={attemptId}
        questionNumber={Number(item.q_num)}
        persistenceEnabled={!preview && Boolean(attemptId)}
        evidenceSelection={evidenceSelection}
        onStartReadingSelection={onStartEvidenceSelection}
        correctionRequired={!item.correct}
        vocabBank={vocabBank}
        sourceExcerpt={solution.source_excerpt}
      /> : null}
      {note}
    </div> : retryHidden ? null : note}
    {/* The new tree puts "Báo lỗi" after the answer, as the sheet draws it. */}
    {v2 ? <div ref={flagRef} className="rr-card__flag" /> : null}
  </article>;
}

const TOO_LONG = 'Đoạn này dài quá. Chỉ chọn 1–3 câu.';

/** One column: the passage and the questions are not on screen together. The
 * old sheet (reading-review-next.css) and the new one (review-v2.css) stack at
 * different widths. */
function isStacked(v2: boolean): boolean {
  return window.matchMedia?.(v2 ? '(max-width: 767px)' : '(max-width: 760px)')?.matches ?? false;
}

const MiniReviewSource = memo(function MiniReviewSource({ html }: { html: string }) {
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
});

function PassagePane({ passage, mode, highlight, highlightScrolls, evidenceQuestion, webExplanationAccess, onMode, onEvidenceSelection, practiceReview, onReturn }: {
  passage: any;
  practiceReview: boolean;
  onReturn(): void;
  mode: PassageMode;
  highlight: string | null;
  /** False when the learner has just marked this text and is back at the question. */
  highlightScrolls: boolean;
  evidenceQuestion: number | null;
  webExplanationAccess?: unknown;
  onMode(mode: PassageMode): void;
  /** `fromButton`: saved with "Dùng đoạn này", not by letting go of the mouse. */
  onEvidenceSelection(selection: EvidenceSelection, fromButton: boolean): void;
}) {
  const v2 = useReviewV2().enabled;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [exactLocated, setExactLocated] = useState(false);
  const html = useMarkdown(passage?.body_markdown || '');
  // One object per text: a new one makes React write the passage again, which drops the learner's selection.
  const inner = useMemo(() => ({ __html: html }), [html]);

  // Before the highlight effect: a located quote then scrolls from the top.
  useEffect(() => { if (v2) sourceToTop(bodyRef.current); }, [passage?.passage_order, v2]);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    body.querySelectorAll('mark.rr-practice-quote').forEach((node) => node.replaceWith(...node.childNodes));
    setExactLocated(false);
    body.querySelectorAll('.rr-src-hl').forEach((element) => element.classList.remove('rr-src-hl'));
    if (!highlight || mode !== 'original' || !html) return;
    if (practiceReview) {
      const quote = String(highlight).replace(/^["'“”\s]+|["'“”\s]+$/g, '').replace(/\s+/g, ' ');
      const matched = markQuote(body, quote, { class: 'rr-practice-quote' });
      setExactLocated(matched);
      if (highlightScrolls) scrollToSource(body.querySelector<HTMLElement>('.rr-practice-quote'), { v2, behavior: 'instant' });
      return;
    }
    const normalized = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const segments = String(highlight).replace(/^["'“”\s]+|["'“”\s]+$/g, '')
      .split(/\s*(?:…|\.\.\.)\s*/).map(normalized).filter((part) => part.length >= 8);
    let first: HTMLElement | null = null;
    for (const element of body.querySelectorAll<HTMLElement>('p, li, td, h1, h2, h3, h4')) {
      const content = normalized(element.textContent || '');
      if (segments.some((segment) => content.includes(segment))) {
        element.classList.add('rr-src-hl');
        if (!first) first = element;
      }
    }
    if (highlightScrolls) scrollToSource(first, { v2, behavior: 'smooth' });
  }, [highlight, highlightScrolls, html, mode, passage?.passage_order, practiceReview, v2]);

  const readSelection = (): PickRead => {
    const body = bodyRef.current;
    const selection = window.getSelection();
    const selectedText = String(selection?.toString() || '').replace(/\s+/g, ' ').trim();
    if (!body || !selectedText) return { kind: 'none' };
    const anchor = selection?.anchorNode instanceof Element
      ? selection.anchorNode : selection?.anchorNode?.parentElement;
    const focus = selection?.focusNode instanceof Element
      ? selection.focusNode : selection?.focusNode?.parentElement;
    if (selectedText.length < 8 || !anchor || !focus || !body.contains(anchor) || !body.contains(focus)) return { kind: 'invalid' };
    if (selectedText.length > 800) return { kind: 'long' };
    const block = anchor.closest('p, li, td, h1, h2, h3, h4');
    const blocks = [...body.querySelectorAll('p, li, td, h1, h2, h3, h4')];
    const blockIndex = block ? blocks.indexOf(block) : -1;
    const paragraph = blockIndex >= 0 ? blockIndex + 1 : null;
    return { kind: 'ok', selection: {
      kind: 'reading_text',
      response: `Passage ${passage?.passage_order || 1}${paragraph ? `, đoạn ${paragraph}` : ''}: “${selectedText}”`,
      locator: {
        kind: 'reading_text', passage_order: passage?.passage_order || 1,
        paragraph_index: paragraph, selected_text: selectedText,
      },
    } };
  };
  const readSelectionRef = useRef(readSelection);
  useEffect(() => { readSelectionRef.current = readSelection; });

  // READING-EVIDENCE-TOUCH-1. Phones send no mouseup for a selection made with
  // a finger, and the keyboard never does, so a valid selection offers "Dùng
  // đoạn này". The last valid one is kept: tapping the button can drop the
  // browser's selection first. A mouse still saves by letting go.
  const waiting = evidenceQuestion !== null && mode === 'original';
  const passageOrder = passage?.passage_order;
  const [picked, setPicked] = useState<EvidenceSelection | null>(null);
  const [tooLong, setTooLong] = useState(false);
  const pointerRef = useRef('mouse');

  useEffect(() => {
    if (!waiting) return undefined;
    // Text selected for something else, such as the question before, is no answer to this one.
    window.getSelection()?.removeAllRanges();
    let dragging = false;
    const read = () => {
      const result = readSelectionRef.current();
      setTooLong(result.kind === 'long');
      if (result.kind === 'ok') setPicked(result.selection);
      else if (result.kind !== 'none') setPicked(null);
    };
    const onChange = () => { if (!dragging) read(); };
    const onDown = (event: PointerEvent) => {
      pointerRef.current = event.pointerType || 'mouse';
      dragging = pointerRef.current === 'mouse';
    };
    // Let go anywhere, also outside the passage, where nothing was saved.
    const onRelease = () => {
      if (!dragging) return;
      dragging = false;
      read();
    };
    document.addEventListener('selectionchange', onChange);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('mouseup', onRelease);
    document.addEventListener('pointercancel', onRelease);
    return () => {
      document.removeEventListener('selectionchange', onChange);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('mouseup', onRelease);
      document.removeEventListener('pointercancel', onRelease);
      setPicked(null);
      setTooLong(false);
    };
  }, [evidenceQuestion, passageOrder, waiting]);

  const save = (selection: EvidenceSelection, fromButton: boolean) => {
    window.getSelection()?.removeAllRanges();
    onEvidenceSelection(selection, fromButton);
  };
  const captureSelection = () => {
    // A tap can send a made-up mouseup: it would save one word before the learner widens the selection.
    if (!waiting || pointerRef.current !== 'mouse') return;
    const result = readSelection();
    if (result.kind === 'ok') save(result.selection, false);
  };

  const accessReason = (webExplanationAccess as { reason?: string } | null)?.reason;
  const hasTranslation = Boolean(String(passage?.translation_vi || '').trim());
  const showTranslationTab = hasTranslation || accessReason === 'cohort_membership_required';
  const effectiveMode: PassageMode = mode === 'translation' && !showTranslationTab ? 'original' : mode;

  const askForEvidence = `Câu ${evidenceQuestion}: bôi chọn 1–3 câu làm bằng chứng.`;

  return <section className={`exam-passage${evidenceQuestion !== null ? ` rr-evidence-mode${v2 ? ` ${pickStyles.frame}` : ''}` : ''}`} id="rr-passage-pane" aria-label="Đoạn văn">
    <div className="rr-passage-toggle" role="group" aria-label="Hiển thị đoạn văn">
      <button type="button" className={`rr-passage-toggle__btn${effectiveMode === 'original' ? ' is-active' : ''}`} aria-pressed={effectiveMode === 'original'} onClick={() => onMode('original')}>Văn bản gốc</button>
      {showTranslationTab ? (
        <button type="button" className={`rr-passage-toggle__btn${effectiveMode === 'translation' ? ' is-active' : ''}`} aria-pressed={effectiveMode === 'translation'} onClick={() => onMode('translation')}>Bài dịch</button>
      ) : null}
    </div>
    {practiceReview && highlight && <div className="rr-evidence-instruction" role="status"><p>{exactLocated ? 'Đã làm sáng đúng phần trích dẫn.' : 'Trích dẫn chưa khớp chính xác với bài gốc; xem lại trích đoạn trong lời giải.'}</p><button type="button" className="rr-locate-btn" onClick={onReturn}>Trở lại câu hỏi</button></div>}
    <h2 className="rr-passage__title">{passage?.title || `Phần ${passage?.passage_order || 1}`}</h2>
    {evidenceQuestion !== null ? <div className={`rr-evidence-instruction${v2 ? ` ${pickStyles.inset}` : ''}`}>
      <div className={pickStyles.line}>
        <p role="status">{tooLong ? TOO_LONG : askForEvidence}</p>
        <span className={pickStyles.room} aria-hidden="true">{askForEvidence}</span>
        <span className={pickStyles.room} aria-hidden="true">{TOO_LONG}</span>
      </div>
      {waiting ? <div className={pickStyles.pick}>
        <span id="rr-evidence-excerpt" className={pickStyles.excerpt}>{picked ? `“${String(picked.locator.selected_text)}”` : 'Chưa chọn đoạn nào.'}</span>
        <button type="button" className={pickStyles.use} aria-describedby="rr-evidence-excerpt" disabled={!picked} onClick={() => { if (picked) save(picked, true); }}>Dùng đoạn này</button>
      </div> : null}
    </div> : null}
    {effectiveMode === 'translation' ? <div ref={bodyRef} className="rr-passage__body md-body">
      {hasTranslation
        ? String(passage.translation_vi).split(/\n\s*\n/).filter(Boolean).map((paragraph, index) => <p key={`${index}-${paragraph}`}>{paragraph.trim()}</p>)
        : <p className="rr-passage__notrans">{accessReason === 'cohort_membership_required'
          ? 'Bản dịch đề Cambridge chỉ dành cho học viên của trung tâm.'
          : 'Chưa có bản dịch cho phần này.'}</p>}
    </div> : html
      ? practiceReview
        ? <div ref={bodyRef} className="rr-passage__body md-body" onMouseUp={captureSelection}><MiniReviewSource html={html} /></div>
        : <div ref={bodyRef} className="rr-passage__body md-body" onMouseUp={captureSelection} dangerouslySetInnerHTML={inner} />
      : <div ref={bodyRef} className="rr-passage__body md-body" onMouseUp={captureSelection}>{passage?.body_markdown || ''}</div>}
  </section>;
}

export function ReadingReviewWorkspace() {
  const { status, user } = useAuth();
  const [params, setParams] = useState<ReturnType<typeof readingReviewParams> | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState('');
  // Only a failure that loading again can fix offers "Thử lại".
  const [canRetry, setCanRetry] = useState(false);
  const [snapshot, setSnapshot] = useState<{ ownerKey: string; data: any } | null>(null);
  const [currentPart, setCurrentPart] = useState(1);
  const [currentQuestion, setCurrentQuestion] = useState<number | null>(null);
  const [mode, setMode] = useState<PassageMode>('original');
  const [highlight, setHighlight] = useState<string | null>(null);
  const [highlightScrolls, setHighlightScrolls] = useState(true);
  const [evidenceTarget, setEvidenceTarget] = useState<EvidenceTarget | null>(null);
  const [savedEvidence, setSavedEvidence] = useState<{ questionNumber: number; stacked: boolean; fromButton: boolean } | null>(null);
  const [evidenceSelections, setEvidenceSelections] = useState<Record<number, EvidenceSelection>>({});
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [diagnostic, setDiagnostic] = useState<DiagnosticState | null>(null);
  const [multiWeakOpen, setMultiWeakOpen] = useState(false);
  const [retryOn, setRetryOn] = useState(false);
  // Results live in this page only, and belong to one attempt and viewer.
  const [retryStore, setRetryStore] = useState<{ owner: string | null; results: Map<number, string> }>(
    () => ({ owner: null, results: new Map() }));
  const v2 = useReviewV2().enabled;
  // New tree, phone only: which column shows (CSS ignores it from 768px).
  const [pane, setPane] = useState<ReviewPane>('questions');
  const [reloadToken, setReloadToken] = useState(0);
  /** The confidence step this attempt still owes, bound to the account it was sent to. */
  const [capture, setCapture] = useState<{ ownerKey: string; envelope: CaptureEnvelope } | null>(null);
  const surveyRef = useRef<HTMLDivElement | null>(null);
  const reviewHeaderRef = useRef<HTMLElement | null>(null);
  const requestRef = useRef(0);

  useEffect(() => {
    const header = reviewHeaderRef.current;
    const pane = header?.closest<HTMLElement>('.exam-questions');
    if (!header || !pane) return;
    const previous = pane.style.scrollPaddingTop;
    const measure = () => { pane.style.scrollPaddingTop = `${header.getBoundingClientRect().height + 16}px`; };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(header);
    return () => { observer?.disconnect(); pane.style.scrollPaddingTop = previous; };
  }, [phase]);

  useEffect(() => { setParams(readingReviewParams(window.location.search)); }, []);

  useEffect(() => {
    const previous = document.body.dataset.textSize;
    document.body.dataset.textSize = 'medium';
    return () => {
      if (previous === undefined) delete document.body.dataset.textSize;
      else document.body.dataset.textSize = previous;
    };
  }, []);

  // Bind every private snapshot to BOTH the resource and the current account
  // (or anonymous capability). AuthProvider can change during a render; this
  // synchronous projection hides the old account before the effect below has
  // a chance to clear/reload it.
  const ownerKey = params
    ? `${params.adminTestId || params.attemptId || 'missing'}:${params.anonId ? `anon:${params.anonId}` : `user:${user?.id || 'none'}`}`
    : null;
  const data = snapshot && snapshot.ownerKey === ownerKey ? snapshot.data : null;
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;

  useEffect(() => {
    if (!params) return;
    if (!params.attemptId && !params.adminTestId) {
      // G02-T11: a review link without its attempt goes back to Reading.
      leaveForParent('/reading/test');
      return;
    }
    if (!params.anonId && status === 'initial-loading') return;
    if (!params.anonId && status === 'signed-out') {
      setSnapshot(null);
      window.location.replace('/login');
      return;
    }

    const requestId = ++requestRef.current;
    const controller = new AbortController();
    setSnapshot(null);
    setExpanded(new Set());
    setHighlight(null);
    setEvidenceTarget(null);
    setEvidenceSelections({});
    setRetryOn(false);
    setRetryStore({ owner: null, results: new Map() });
    setCapture(null);
    setError('');
    setPhase('loading');

    void (async () => {
      try {
        const ready = await whenGlobalReady(
          () => typeof window !== 'undefined' && Boolean(window.api?.getWith),
          'window.api (Reading review)',
          { signal: controller.signal },
        );
        if (requestRef.current !== requestId || controller.signal.aborted) return;
        if (!ready) throw new Error('Không thể kết nối lớp dữ liệu.');
        const path = params.adminTestId
          ? `/admin/reading/content/tests/${encodeURIComponent(params.adminTestId)}/preview`
          : `/api/reading/test/attempts/${encodeURIComponent(params.attemptId!)}/review`;
        const raw = await window.api.getWith<unknown>(
          path,
          params.anonId ? { 'X-Reading-Anon': params.anonId } : undefined,
          { noRedirect: true, signal: controller.signal },
        );
        const normalized = normalizeReadingReview(raw);
        if (requestRef.current !== requestId || controller.signal.aborted) return;
        if (!params.adminTestId && normalized.attemptId !== params.attemptId) {
          throw new Error('Mã bài làm trong phản hồi không khớp yêu cầu.');
        }
        if (!normalized.review.length || !normalized.passages.length) {
          setPhase('empty');
          return;
        }
        setSnapshot({ ownerKey: ownerKey!, data: normalized });
        const firstWrong = normalized.review.find((item: any) => readingReviewMatchesFilter(item, 'wrong'));
        const firstItem = firstWrong || normalized.review[0];
        setCurrentPart(firstItem.passage_order);
        setCurrentQuestion(firstItem.q_num);
        // New tree (FR-105): the filter follows `?only=wrong`, so a reload keeps it.
        setFilter(normalized.preview ? 'all'
          : v2 ? (onlyWrongFromSearch(window.location.search) ? 'wrong' : 'all')
          : (firstWrong ? 'wrong' : 'all'));
        setMode('original');
        setPhase('ready');
      } catch (caught) {
        if (requestRef.current !== requestId || controller.signal.aborted) return;
        const code = statusOf(caught);
        if (code === 401 && !params.anonId) {
          window.location.replace('/login');
          return;
        }
        if (code === 404) { setPhase('empty'); return; }
        const envelope = reviewCaptureEnvelope(caught, params.attemptId);
        if (envelope) { setCapture({ ownerKey: ownerKey!, envelope }); setPhase('capture'); return; }
        // The step is owed but its question list is unusable: not "chưa nộp".
        const brokenCapture = isReviewCaptureRequired(caught);
        setCanRetry(brokenCapture || ![401, 403, 409].includes(code));
        if (code === 409 && !brokenCapture) setError('Bài làm này chưa nộp — chưa có chữa bài. Hãy hoàn thành và nộp bài trước.');
        else if (code === 401 || code === 403) setError(params.anonId
          ? 'Không xem được chữa bài này (liên kết không còn hiệu lực hoặc thuộc phiên khác).'
          : 'Bài làm này không thuộc tài khoản của bạn.');
        else {
          console.warn('[reading-review] load failed', caught);
          setError('Không tải được chữa bài. Vui lòng thử lại.');
        }
        setPhase('error');
      }
    })();

    return () => controller.abort();
    // v2 is fixed for the workspace's life (the frame mounts it once, in its final tree).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey, params, reloadToken, status, user?.id]);

  useEffect(() => {
    document.body.classList.toggle('is-exam-preview', Boolean(data?.preview));
    return () => document.body.classList.remove('is-exam-preview');
  }, [data?.preview]);

  const allCurrentItems = useMemo(() => (data?.review || []).filter((item: any) => item.passage_order === currentPart), [currentPart, data]);
  const currentItems = useMemo(() => allCurrentItems.filter((item: any) => readingReviewMatchesFilter(item, filter)), [allCurrentItems, filter]);
  const retrying = useMemo(() => readingRetryOffered(data), [data]) && retryOn;
  const retry = useMemo(() => ({
    on: retrying,
    results: retryStore.owner !== null && retryStore.owner === ownerKey ? retryStore.results : new Map<number, string>(),
  }), [ownerKey, retryStore, retrying]);
  const openableItems = currentItems.filter((item: any) => !readingRetryHides(item, retry));
  const allOpen = openableItems.length > 0 && openableItems.every((item: any) => expanded.has(item.q_num));
  const recheck = async (item: any, answer: string): Promise<boolean> => {
    if (!data?.attemptId || !ownerKey || typeof window.api?.postWith !== 'function') return false;
    const owner = ownerKey;
    let result: string | null;
    try {
      result = readingRetryResult(await postBrowserJsonAtWith(READING_RECHECK_CONTRACT,
        readingRecheckPath(data.attemptId, item.q_num), { user_answer: answer }, { noRedirect: true }), null);
    } catch (caught) {
      result = readingRetryResult(null, caught);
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
  };
  const passage = useMemo(() => (data?.passages || []).find((item: any) => item.passage_order === currentPart) || null, [currentPart, data]);
  const back = useMemo(() => readingReviewBackTarget(params), [params]);
  const timeSummary = useMemo(() => readingReviewTimeSummary(data, params), [data, params]);
  const skills = useMemo(() => readingReviewSkillRows(data?.skillBreakdown, SKILL_LABELS, data?.review), [data]);
  const totals = useMemo(() => readingReviewTotals(data?.review), [data]);
  const wrongCount = totals.incorrect + totals.blank;
  // The new tree sits inside LearnerShell, which owns the page's <main> and banner.
  const MainTag = v2 ? 'div' : 'main';
  // FR-106: no note box on an anonymous share link or a preview.
  const notesEnabled = v2 && phase === 'ready' && Boolean(data?.attemptId) && !data?.preview && !params?.anonId;
  const notes = useReviewNotes('reading', notesEnabled ? data!.attemptId : null, notesEnabled,
    user?.id ? ownerKey : null);
  const flaggedSet = useMemo(() => new Set<number>(data?.myFlaggedQNums || []), [data]);
  const hasVocab = useMemo(() => hasAnyReviewVocab(data?.review), [data?.review]);
  const vocabBank = useReviewVocabBank(
    phase === 'ready' && Boolean(data) && !data?.preview && !params?.anonId && status === 'signed-in' && hasVocab,
    user?.id ?? null,
  );
  const [vocabUnits, setVocabUnits] = useState<Record<string, string>>({});

  useEffect(() => {
    setMultiWeakOpen(false);
    if (
      phase !== 'ready'
      || !ownerKey
      || !data?.attemptId
      || data.preview
      || params?.anonId
      || status !== 'signed-in'
      || typeof window.api?.getWith !== 'function'
    ) {
      setDiagnostic(null);
      return undefined;
    }
    const currentOwnerKey = ownerKey;
    const controller = new AbortController();
    let disposed = false;
    let settled = false;
    const timeoutId = window.setTimeout(() => {
      if (disposed || settled) return;
      settled = true;
      controller.abort();
      setDiagnostic({ ownerKey: currentOwnerKey, status: 'error' });
    }, READING_MULTI_WEAK_TIMEOUT_MS);
    const diagnosticRequest = getBrowserJson('/api/reading/diagnostic', undefined, controller.signal, { noRedirect: true });
    if (!diagnosticRequest || typeof diagnosticRequest.then !== 'function') {
      window.clearTimeout(timeoutId);
      setDiagnostic(null);
      return undefined;
    }
    setDiagnostic({ ownerKey: currentOwnerKey, status: 'loading' });
    void diagnosticRequest
      .then((payload) => {
        window.clearTimeout(timeoutId);
        if (disposed || settled || controller.signal.aborted) return;
        settled = true;
        setDiagnostic({ ownerKey: currentOwnerKey, status: 'ready', payload });
      })
      .catch(() => {
        window.clearTimeout(timeoutId);
        if (disposed || settled || controller.signal.aborted) return;
        settled = true;
        setDiagnostic({ ownerKey: currentOwnerKey, status: 'error' });
      });
    return () => {
      disposed = true;
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [data?.attemptId, data?.preview, ownerKey, params?.anonId, phase, status]);

  const multiWeak = useMemo(() => {
    if (phase !== 'ready' || !ownerKey || !data?.attemptId || data.preview || params?.anonId || status !== 'signed-in') {
      return null;
    }
    if (!diagnostic || diagnostic.ownerKey !== ownerKey || diagnostic.status === 'loading') {
      return null;
    }
    if (diagnostic.status === 'error') {
      return READING_MULTI_WEAK_ERROR_MODEL;
    }
    const model = resolveReadingMultiWeakModel(diagnostic.payload, data.attemptId, SKILL_LABELS);
    return model.mode === 'hidden' ? null : model;
  }, [data?.attemptId, data?.preview, diagnostic, ownerKey, params?.anonId, phase, status]);

  useEffect(() => {
    setVocabUnits({});
    if (phase !== 'ready' || !data?.review || data.preview || params?.anonId || status !== 'signed-in') return undefined;
    const terms = collectVocabLookupTerms(data.review);
    if (!terms.length || typeof window.api?.postWith !== 'function') return undefined;
    const controller = new AbortController();
    let disposed = false;
    void window.api.postWith<unknown>(
      '/api/me/vocabulary/context-links',
      { terms },
      {},
      { signal: controller.signal, noRedirect: true },
    ).then((payload) => {
      if (disposed || controller.signal.aborted) return;
      const resolved: Record<string, string> = {};
      for (const link of normalizeVocabContextLinks(payload)) {
        const key = normalizeVocabLookupTerm(link.requestTerm);
        if (key && !resolved[key]) resolved[key] = link.unitSlug;
      }
      setVocabUnits(resolved);
    }).catch(() => {
      if (!disposed) setVocabUnits({});
    });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [data, params?.anonId, phase, status]);

  // FR-105: the new tree writes the filter into `?only=wrong` (replace, no history entry).
  useEffect(() => {
    if (!v2 || phase !== 'ready' || data?.preview) return;
    const next = withOnlyWrong(window.location.href, filter === 'wrong');
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [data?.preview, filter, phase, v2]);

  useEffect(() => {
    const host = surveyRef.current;
    if (!host || !data?.attemptId || data.preview) return;
    const controller = new AbortController();
    let disposed = false;
    void whenGlobalReady(
      () => typeof window !== 'undefined' && typeof (window as any).AverFeedback?.mountSurvey === 'function',
      'AverFeedback (Reading review survey)',
      { signal: controller.signal },
    ).then((ready) => {
      if (!disposed && !controller.signal.aborted && ready && typeof window !== 'undefined' && surveyRef.current) {
        (window as any).AverFeedback.mountSurvey(surveyRef.current, {
          skill: 'reading',
          attemptId: data.attemptId,
          hasAudio: false,
          anonId: params?.anonId,
          qNums: data.review.map((item: any) => item.q_num),
        });
      }
    });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [data, params?.anonId]);

  const selectQuestion = useCallback((item: any) => {
    if (filter !== 'all' && !readingReviewMatchesFilter(item, filter)) setFilter('all');
    setEvidenceTarget(null);
    setCurrentPart(item.passage_order);
    setCurrentQuestion(item.q_num);
    setHighlight(null);
    setPane('questions');
    if (!readingRetryHides(item, retry)) setExpanded((previous) => new Set(previous).add(item.q_num));
    requestAnimationFrame(() => document.getElementById(`reading-review-q-${item.q_num}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }, [filter, retry]);

  const locate = useCallback((excerpt: string) => {
    setMode('original');
    setHighlight(null);
    setHighlightScrolls(true);
    setPane('source');
    requestAnimationFrame(() => setHighlight(excerpt));
  }, []);
  // One column: "Bôi chọn trong bài đọc" shows the start of the passage...
  useEffect(() => {
    if (!evidenceTarget || !isStacked(v2)) return;
    const source = document.getElementById('rr-passage-pane');
    // The old page keeps its top bar in view, over the page.
    const bar = v2 ? 0 : document.querySelector('.rr-topbar')?.getBoundingClientRect().height ?? 0;
    if (source) window.scrollBy({ top: source.getBoundingClientRect().top - bar, behavior: 'instant' });
  }, [evidenceTarget, v2]);
  // ...and saving goes back to the step that now holds the evidence.
  useEffect(() => {
    if (!savedEvidence) return undefined;
    const step = document.querySelector<HTMLElement>(`#reading-review-q-${savedEvidence.questionNumber} .wex-stage.is-current`);
    // The button just used is gone: focus returns to the one that opened the passage.
    if (savedEvidence.fromButton) step?.querySelector<HTMLElement>('.wex-evidence-actions button')?.focus({ preventScroll: true });
    if (!savedEvidence.stacked) return undefined;
    // The panel shows the evidence one render later.
    let frame = 0;
    let framesLeft = 30;
    const reveal = () => {
      const evidence = step?.querySelector('.wex-selection');
      if (evidence) evidence.scrollIntoView({ behavior: 'instant', block: 'center' });
      else if (framesLeft-- > 0) frame = requestAnimationFrame(reveal);
    };
    frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [savedEvidence]);
  const nextActions = useMemo(() => readingReviewNextActions(data, params), [data, params]);
  const showClassNextActions = Boolean(
    phase === 'ready'
    && nextActions
    && params?.from === 'my-class'
    && !params?.anonId
    && !params?.adminTestId
    && !params?.sittingId
    && status !== 'signed-out',
  );
  const classNext = useClassReviewNextStep({
    enabled: showClassNextActions,
    skill: 'reading',
    attemptId: data?.attemptId ?? params?.attemptId ?? null,
    classItemId: data?.classAssignmentItemId ?? params?.classItem ?? null,
    backHref: nextActions?.back.href || '/course/assigned',
    ownerKey: ownerKey || '',
  });

  const filterGroup = data && !data.preview ? <div className="rr-filter" role="group" aria-label="Lọc kết quả câu hỏi">{([
              ['wrong', v2 ? 'Chỉ câu sai' : 'Cần xem lại'], ['blank', 'Bỏ trống'], ['all', 'Tất cả'], ['correct', 'Đúng'],
            ] as [ReviewFilter, string][]).map(([value, label]) => <button type="button" className={`rr-filter__button${v2 && value === 'wrong' ? ' rr-filter__only-wrong' : ''}${filter === value ? ' is-active' : ''}`} aria-pressed={filter === value} onClick={() => setFilter(v2 && value === 'wrong' && filter === 'wrong' ? 'all' : value)} key={value}>{label}</button>)}</div> : null;
  const retryToggle = readingRetryOffered(data) ? <button type="button" className={`rr-filter__button rr-retry-toggle${retrying ? ' is-active' : ''}`} aria-pressed={retrying} onClick={() => {
    // A sentence still marked in the passage would point at an answer now hidden.
    if (!retrying) { setHighlight(null); setEvidenceTarget(null); }
    setRetryOn(!retrying);
  }}>Thử lại câu sai trước</button> : null;
  const questionTotal = data ? data.review.length : 0;
  // Clearing the error in the same step removes the button, so a second press has nothing to hit.
  const reload = () => { setError(''); setPhase('loading'); setReloadToken((token) => token + 1); };

  const lateNote = data && !data.preview ? <ClassLateNote
    kind="reading"
    attemptId={data.attemptId}
    classWork={Boolean(data.classAssignmentItemId || params?.classItem) || params?.from === 'my-class'}
  /> : null;

  return <>
    <ReviewNotesLeaveGuard notes={notes} />
    {v2 ? <ReviewV2Head
      skill="Reading"
      skillHref="/reading"
      page="Xem lại từng câu"
      title={data?.title || null}
      titleLang="en"
      score={data && !data.preview ? `Đúng ${data.score ?? totals.correct} trên ${data.maxScore || questionTotal} câu` : null}
      detail={!data ? null : data.preview
        ? `${questionTotal} câu trong đề · Xem đáp án, trích đoạn nguồn và lời giải trước khi xuất bản.`
        : `sai ${totals.incorrect} · bỏ trống ${totals.blank}`}
      caption={!data || data.preview ? null
        : data.bandEstimate != null ? `Band ước lượng ${formatBand(data.bandEstimate)}`
          : data.module === 'general_training' ? 'General Training: chỉ có điểm thô, chưa quy ra band.' : 'Bài này không quy ra band.'}
      note={lateNote}
      back={back}
    /> : null}
    <header className="exam-topbar rr-topbar" role={v2 ? undefined : 'banner'}>
      {v2 ? null : <div className="rr-topbar__left">
        <a className="rr-back" href={back.href}>{back.label}</a>
        <span className="rr-test-label">{data?.title || 'Chữa bài'}</span>
      </div>}
      <div className="rr-topbar__right">
        {data?.preview ? <p className="rr-preview-banner" role="status">XEM TRƯỚC — chưa ai làm bài này. Ô trả lời để trống và không có điểm; đáp án + giải thích là thật.</p> : null}
        {!v2 && data && !data.preview ? <div className="rr-topbar-summary" aria-live="polite">
          {data.module === 'general_training' && data.bandEstimate == null ? (
            <span className="rr-topbar-summary__band"><small>General Training</small>Điểm thô {data.score ?? '—'}/{data.maxScore}</span>
          ) : (
            <span className="rr-topbar-summary__band"><small>Ước tính</small>Band {data.bandEstimate == null ? '—' : formatBand(data.bandEstimate)}</span>
          )}
          <span className="rr-topbar-summary__score"><small>Kết quả</small>{data.score ?? '—'}/{data.maxScore} câu</span>
        </div> : null}
        {timeSummary ? <div className="rr-time-summary" data-testid="rr-time-summary">
          <p className="rr-time-summary__line">{timeSummary.label}: <strong>{timeSummary.durationText}</strong></p>
          {timeSummary.suggestionText ? <p className="rr-time-summary__hint">{timeSummary.suggestionText}</p> : null}
        </div> : null}
        {skills.length ? <div className="rr-skills" aria-label="Phân bố kỹ năng">{skills.map((skill: any) => <a
          href={readingSkillPracticeHref(skill.key)}
          className={`rr-skill-chip rr-skill-chip--link ${skill.percent >= 75 ? 'is-strong' : skill.percent >= 50 ? 'is-mid' : 'is-weak'}`}
          title={skill.label}
          aria-label={`Luyện kỹ năng ${skill.label} (${skill.correct}/${skill.total})`}
          key={skill.key}
        ><span className="rr-skill-chip__name">{skill.label}</span><span className="rr-skill-chip__count">{skill.correct}/{skill.total}</span></a>)}</div> : null}
        {multiWeak ? (
          <section className="rr-multi-weak" aria-label={multiWeak.title}>
            <button
              type="button"
              className="rr-multi-weak__toggle"
              aria-expanded={multiWeakOpen}
              aria-controls="rr-multi-weak-panel"
              onClick={() => setMultiWeakOpen((open) => !open)}
            >
              <span className="rr-multi-weak__title">{multiWeak.title}</span>
              <span className="rr-multi-weak__badge">
                {multiWeak.mode === 'ready'
                  ? `${multiWeak.items.length} kỹ năng`
                  : multiWeak.mode === 'stale_attempt'
                    ? 'Theo lượt mới nhất'
                    : multiWeak.mode === 'error'
                      ? 'Chưa tải được'
                      : '0 kỹ năng'}
              </span>
              <span className="rr-multi-weak__chevron" aria-hidden="true">{multiWeakOpen ? '▾' : '▸'}</span>
            </button>
            <div id="rr-multi-weak-panel" className="rr-multi-weak__panel" hidden={!multiWeakOpen}>
              {multiWeak.mode === 'ready' ? (
                <ul className="rr-multi-weak__list">
                  {multiWeak.items.map((item) => (
                    <li className={`rr-multi-weak__item is-${item.diagnosticLevel}`} key={item.skillTag}>
                      <div className="rr-multi-weak__item-main">
                        <span className="rr-multi-weak__skill">{item.label}</span>
                        <div className="rr-multi-weak__metrics">
                          <span>{item.currentText}</span>
                          <span>{item.aggregateText}</span>
                        </div>
                        <p className="rr-multi-weak__trend">{item.trendText}</p>
                      </div>
                      <a className="rr-multi-weak__action" href={item.practiceHref}>{item.practiceLabel}</a>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="rr-multi-weak__notice">
                  <p className="rr-multi-weak__msg" role={multiWeak.mode === 'error' ? 'status' : undefined}>{multiWeak.message}</p>
                  {multiWeak.mode === 'stale_attempt' && multiWeak.latestHref ? (
                    <a className="rr-multi-weak__action" href={multiWeak.latestHref}>{multiWeak.latestLabel}</a>
                  ) : null}
                </div>
              )}
            </div>
          </section>
        ) : null}
      </div>
    </header>

    {phase === 'loading' ? <MainTag className="exam-state-shell"><p className="exam-state-msg" role="status">Đang tải chữa bài…</p></MainTag> : null}
    {phase === 'empty' ? <MainTag className="exam-state-shell"><p className="exam-state-msg">Không tìm thấy bài làm để chữa.</p></MainTag> : null}
    {phase === 'error' ? <MainTag className="exam-state-shell"><div className="reading-review-next-error" role="alert"><p className="exam-state-msg exam-state-msg--error">{error}</p>
      {canRetry ? <button type="button" className="rr-next__btn2" onClick={reload}>Thử lại</button> : null}
      {v2 ? null : <a href={back.href}>{back.label}</a>}</div></MainTag> : null}

    {phase === 'capture' && capture?.ownerKey === ownerKey ? <MockPostTestCapture
      key={ownerKey}
      skill="reading"
      envelope={capture.envelope}
      embedded={v2}
      completionLabel="Save and view review"
      // Read the review again rather than trust the save's own result payload.
      onComplete={() => { if (ownerKeyRef.current === capture.ownerKey) reload(); }}
    /> : null}

    {phase === 'ready' && data ? <>
      {v2 ? <>
        <div className="rv-filters">{filterGroup}{retryToggle}</div>
        <ReviewPaneSwitch pane={pane} sourceLabel="Bài đọc" onPane={setPane} />
      </> : null}
      <MainTag className="exam-split" data-pane={v2 ? pane : undefined}>
        <PassagePane
          passage={passage}
          practiceReview={data.practiceReview}
          onReturn={() => {
            // The column must be on screen before the browser can scroll or focus in it.
            flushSync(() => setPane('questions'));
            const card = document.getElementById(`reading-review-q-${currentQuestion}`);
            card?.scrollIntoView({ behavior: 'instant', block: 'center' });
            card?.querySelector<HTMLElement>('button')?.focus();
          }}
          mode={mode}
          highlight={highlight}
          highlightScrolls={highlightScrolls}
          evidenceQuestion={evidenceTarget?.passageOrder === currentPart
            ? evidenceTarget.questionNumber : null}
          webExplanationAccess={data.webExplanationAccess}
          onMode={(next) => { setMode(next); setHighlight(null); }}
          onEvidenceSelection={(selection, fromButton) => {
            const target = evidenceTarget;
            if (!target || !readingEvidenceMatchesTarget(target, currentPart, selection)) {
              setEvidenceTarget(null);
              return;
            }
            setEvidenceSelections((previous) => ({ ...previous, [target.questionNumber]: selection }));
            const stacked = isStacked(v2);
            setHighlightScrolls(!stacked);
            setHighlight(selection.response.replace(/^.*?:\s*[“"]|[”"]$/g, ''));
            setEvidenceTarget(null);
            setSavedEvidence({ questionNumber: target.questionNumber, stacked, fromButton });
            setPane('questions');
          }}
        />
        <div className="exam-divider" aria-hidden="true" />
        <section className="exam-questions rr-review" aria-label="Chữa từng câu">
          {!data.preview ? <ReviewContextNotice value={data.contextSource} /> : null}
          {v2 ? null : <header className="rr-review-header" ref={reviewHeaderRef}>
            <div><p className="rr-review-header__eyebrow">BÀN CHỮA BÀI</p><h1>Hiểu lỗi, sửa đúng cách</h1><p className="rr-review-header__copy">{data.preview
              ? `${data.review.length} câu trong đề · Xem đáp án, trích đoạn nguồn và lời giải trước khi xuất bản.`
              : `${totals.incorrect} câu sai · ${totals.blank} câu bỏ trống · ${totals.correct} câu đúng. ${readingReviewSummaryGuidance(totals)}`}</p></div>
            {filterGroup}{retryToggle}
          </header>}
          {v2 ? null : <div style={{ paddingInline: 'var(--av-space-4)' }}>{lateNote}</div>}
          <div className="rr-review-tools">
            <span>Passage {currentPart} · {currentItems.length} câu đang hiển thị</span>
            <button type="button" className="rr-expand-all" aria-pressed={allOpen} disabled={!openableItems.length} onClick={() => {
              setExpanded((previous) => {
                const next = new Set(previous);
                openableItems.forEach((item: any) => allOpen ? next.delete(item.q_num) : next.add(item.q_num));
                return next;
              });
              if (allOpen) setHighlight(null);
            }}>{allOpen ? 'Thu gọn tất cả' : 'Mở tất cả'}</button>
          </div>
          {!v2 && !data.preview ? <div className="exam-review-guide" aria-label="Cách chữa bài hiệu quả"><span><b>1</b><span><small>Quan sát</small>Tự tìm bằng chứng</span></span><span><b>2</b><span><small>Đối chiếu</small>So đáp án</span></span><span><b>3</b><span><small>Rút kinh nghiệm</small>Phân tích bẫy</span></span></div> : null}
          {retrying ? <p className="rr-retry-progress" role="status">{readingRetryProgressLabel(data.review, retry.results)}. Đọc lại đoạn có câu sai rồi trả lời lại một lần; đáp án và lời giải mở sau đó. Điểm bài làm không đổi.</p> : null}
          <div className="rr-cards">{currentItems.length ? currentItems.map((item: any) => <QuestionCard
            item={item}
            expanded={expanded.has(item.q_num)}
            selected={currentQuestion === item.q_num}
            preview={data.preview}
            attemptId={data.attemptId}
            anonId={params?.anonId || null}
            evidenceSelection={evidenceSelections[item.q_num] || null}
            webExplanationAccess={data.webExplanationAccess}
            flagged={flaggedSet.has(item.q_num)}
            note={notesEnabled && (notes.status === 'loading' || notes.status === 'ready')
              ? <ReviewNote skill="reading" attemptId={data.attemptId} qNum={item.q_num} notes={notes} />
              : null}
            retryHidden={readingRetryHides(item, retry)}
            retryResult={retrying ? retry.results.get(item.q_num) ?? null : null}
            onRecheck={(answer) => recheck(item, answer)}
            onToggle={() => {
              setCurrentQuestion(item.q_num);
              setExpanded((previous) => {
                const next = new Set(previous);
                if (next.has(item.q_num)) next.delete(item.q_num); else next.add(item.q_num);
                return next;
              });
            }}
            onLocate={(excerpt) => { if (data.practiceReview) setCurrentQuestion(item.q_num); locate(excerpt); }}
            onStartEvidenceSelection={() => {
              setCurrentQuestion(item.q_num);
              setCurrentPart(item.passage_order);
              setMode('original');
              setHighlight(null);
              setPane('source');
              setEvidenceTarget({
                questionNumber: Number(item.q_num),
                passageOrder: Number(item.passage_order),
              });
            }}
            vocabUnits={vocabUnits}
            vocabBank={vocabBank}
            key={item.q_num}
          />) : v2 && filter === 'wrong' && !wrongCount
            ? <div className="exam-review-empty rv-all-correct" role="status"><p>Bạn đã trả lời đúng toàn bộ bài này.</p><button type="button" className="rr-filter__button" onClick={() => setFilter('all')}>Tất cả</button></div>
            : <p className="exam-review-empty">Không có câu nào trong bộ lọc này ở Passage {currentPart}.</p>}</div>
          <div className="rr-review-feedback" ref={surveyRef} />
          {nextActions ? (
            <section className="rr-next" aria-labelledby="rr-next-title">
              <h2 id="rr-next-title" className="rr-next__title">Làm gì tiếp</h2>
              {showClassNextActions && classNext.openError ? <p className="rr-next__error" role="status">{classNext.openError}</p> : null}
              <div className="rr-next__actions">
                {showClassNextActions && classNext.nextExit && classNext.row ? (
                  <div>
                    <button
                      type="button"
                      className="rr-next__btn"
                      disabled={classNext.opening}
                      onClick={() => void classNext.openNext()}
                    >
                      {classNext.opening ? 'Đang mở…' : `Bài giao tiếp theo: ${classNext.nextExit.detail}`}
                    </button>
                  </div>
                ) : null}
                {nextActions.retry ? (
                  <div>
                    <a className="rr-next__btn" href={nextActions.retry.href}>{nextActions.retry.label}</a>
                    <p className="rr-next__cap">{nextActions.retry.note}</p>
                  </div>
                ) : null}
                <div>
                  <a className="rr-next__btn2" href={nextActions.back.href}>{nextActions.back.label}</a>
                </div>
              </div>
            </section>
          ) : null}
        </section>
      </MainTag>
      <footer className="exam-palette" ref={v2 ? measureStrip : undefined} role="navigation" aria-label="Chọn câu để chữa">
        <div className="exam-palette__grid" onFocus={v2 ? revealInRow : undefined} role="group" aria-label={`${data.review.length} câu`}>{data.passages.map((part: any) => <div className="exam-palette__group" key={part.passage_order}>
          <span className="exam-palette__group-label">Passage {part.passage_order}</span>
          <div className="exam-palette__group-btns">{data.review.filter((item: any) => item.passage_order === part.passage_order).map((item: any) => <button
            type="button"
            className={`exam-palette__q rr-nav-q${data.preview ? '' : readingRetryHides(item, retry) ? ' is-retry-pending' : ` is-${readingReviewAnswerStatus(item)}`}${currentQuestion === item.q_num ? ' is-current' : ''}`}
            aria-current={currentQuestion === item.q_num ? 'true' : undefined}
            aria-label={`Câu ${item.q_num}${data.preview ? ' — xem trước' : ` — ${readingRetryHides(item, retry) ? 'chưa thử lại' : ANSWER_ARIA_LABELS[readingReviewAnswerStatus(item)]}`}`}
            onClick={() => selectQuestion(item)}
            key={item.q_num}
          >{item.q_num}</button>)}</div>
        </div>)}</div>
        <div className="rr-nav-legend" aria-hidden="true">
          <span className="rr-nav-legend__item"><span className="rr-nav-legend__swatch is-correct" />Đúng</span>
          <span className="rr-nav-legend__item"><span className="rr-nav-legend__swatch is-incorrect" />Sai</span>
          <span className="rr-nav-legend__item"><span className="rr-nav-legend__swatch is-blank" />Bỏ trống</span>
        </div>
      </footer>
    </> : null}
  </>;
}
