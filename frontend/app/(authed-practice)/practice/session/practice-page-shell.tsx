'use client';

import Link from 'next/link';
import { flushSync } from 'react-dom';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';

import { FullTestNarrowNotice } from '@/components/exam-room/full-test-narrow-notice';
import { SpeakingPrepFocus } from '@/components/speaking/prep-focus-reminder';
import { getBrowserJsonAt } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import {
  buildSpeakingVocabHintsPath,
  normalizeSpeakingTopicKey,
  shouldShowSpeakingVocabHints,
  type SpeakingTopicVocabMatch,
} from '@/lib/speaking-topic-vocab-hints.mjs';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import { useFullTestGate } from '@/lib/use-full-test-gate';
import { micState, type MicState } from './mic-status';
import { speakingRoomSlots } from './practice-exam-room';
import { topicLabel } from '@/lib/speaking-topic-label.mjs';

// EXAMSPEAK-0072: the focus bar, with the "Bản in" styles and fonts it brings,
// loads only when the `speaking` flag is on, so the flag-off page loads exactly
// what it did (UIBASE-0056 FR-003).
const PracticeExamRoom = lazy(() => import('./practice-exam-room-frame').then((module) => ({ default: module.PracticeExamRoom })));

type PlayerStateStore = {
  getStateSnapshot(): null | string;
  getViewSnapshot(): any;
  subscribeState(listener: () => void): () => void;
  subscribeView(listener: () => void): () => void;
  updateView(section: string, patch: Record<string, unknown>): boolean;
};

type PracticeMethod =
  | 'backToSheet'
  | 'chooseModeAndStart'
  | 'discardP2SubmissionRetry'
  | 'downloadAudio'
  | 'downloadPDFs'
  | 'finishSession'
  | 'goToRecording'
  | 'nextQuestion'
  | 'playQuestion'
  | 'replayAudio'
  | 'requestFollowup'
  | 'skipFollowup'
  | 'resetRecording'
  | 'reRecordRejectedAnswer'
  | 'retryFullTestSubmissions'
  | 'retryNextPart'
  | 'retryP2Submission'
  | 'retryResumeCompletion'
  | 'revealQuestionText'
  | 'setQMode'
  | 'sheetListen'
  | 'sheetReview'
  | 'sheetRetrySubmission'
  | 'sheetToggleRecording'
  | 'startP2Prep'
  | 'startP2SpeakingEarly'
  | 'startRecording'
  | 'stopP2SpeakingEarly'
  | 'stopRecording'
  | 'submitSheet'
  | 'submitRecording'
  | 'trackGrammarResource';

function callPractice(method: PracticeMethod, ...args: unknown[]) {
  const app = (window as any).PracticeApp;
  if (!app || typeof app[method] !== 'function') return;
  app[method](...args);
}

function normalizeActivationKey(key: string): 'Enter' | ' ' | null {
  if (key === 'Enter') return 'Enter';
  if (key === ' ' || key === 'Spacebar') return ' ';
  return null;
}

function preHandoffKeyFromEvent(event: {
  key: string;
  repeat: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): 'Enter' | ' ' | null {
  if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return null;
  return normalizeActivationKey(event.key);
}

function Icon({ name, className = '' }: { name: string; className?: string }) {
  let paths: ReactNode;
  switch (name) {
    case 'chevron-left':
      paths = <path d="m15 18-6-6 6-6" />;
      break;
    case 'alert-triangle':
      paths = <><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" /><path d="M12 9v4" /><path d="M12 17h.01" /></>;
      break;
    case 'eye':
      paths = <><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" /><circle cx="12" cy="12" r="3" /></>;
      break;
    case 'volume-2':
      paths = <><path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" /><path d="M16 9a5 5 0 0 1 0 6" /><path d="M19.364 18.364a9 9 0 0 0 0-12.728" /></>;
      break;
    case 'mic':
      paths = <><path d="M12 19v3" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><rect x="9" y="2" width="6" height="13" rx="3" /></>;
      break;
    case 'square':
      paths = <rect width="18" height="18" x="3" y="3" rx="2" />;
      break;
    case 'rotate-ccw':
      paths = <><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /></>;
      break;
    case 'check-circle':
      paths = <><path d="M21.801 10A10 10 0 1 1 17 3.335" /><path d="m9 11 3 3L22 4" /></>;
      break;
    case 'check-circle-2':
      paths = <><circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" /></>;
      break;
    case 'upload':
      paths = <><path d="M12 3v12" /><path d="m17 8-5-5-5 5" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /></>;
      break;
    case 'play':
      paths = <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />;
      break;
    case 'arrow-left':
      paths = <><path d="m12 19-7-7 7-7" /><path d="M19 12H5" /></>;
      break;
    case 'arrow-right':
      paths = <><path d="M5 12h14" /><path d="m12 5 7 7-7 7" /></>;
      break;
    case 'check':
      paths = <path d="M20 6 9 17l-5-5" />;
      break;
    case 'clock':
      paths = <><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></>;
      break;
    case 'clipboard-list':
      paths = <><rect width="8" height="4" x="8" y="2" rx="1" ry="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /><path d="M12 11h4" /><path d="M12 16h4" /><path d="M8 11h.01" /><path d="M8 16h.01" /></>;
      break;
    case 'download':
      paths = <><path d="M12 15V3" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /></>;
      break;
    case 'file-down':
      paths = <><path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" /><path d="M14 2v5a1 1 0 0 0 1 1h5" /><path d="M12 18v-6" /><path d="m9 15 3 3 3-3" /></>;
      break;
    default:
      paths = null;
  }
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`lucide lucide-${name}${className ? ` ${className}` : ''}`}>
      {paths}
    </svg>
  );
}

function ScorePills({ bands }: { bands: any[] }) {
  if (!bands?.length) return null;
  return <>{bands.map((band) => (
    <div
      key={band.label}
      data-criterion={band.label}
      title={band.title || undefined}
      className={`ds-band-pill ds-band-pill-${band.tone || 'fc'}`}
      style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', borderRadius: 10, padding: '6px 14px', margin: '0 3px' }}
    >
      <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 2, opacity: .6 }}>{band.label}</span>
      <span style={{ fontSize: 20, fontWeight: 700 }}>{band.display}</span>
    </div>
  ))}</>;
}

type VocabHintsResponse = ApiGetJson<'/api/advanced-vocab/hints/{code}'>;
type VocabHintItem = NonNullable<VocabHintsResponse['items']>[number];
type VocabHintsPayload = Omit<VocabHintsResponse, 'items'> & {
  items: VocabHintItem[];
};

function SpeakingVocabHints({
  match,
  topicKey,
  cache,
  stopAudioRef,
}: {
  match: SpeakingTopicVocabMatch | null;
  topicKey: string;
  cache: Map<string, VocabHintsPayload>;
  stopAudioRef?: MutableRefObject<(() => void) | null>;
}) {
  const path = buildSpeakingVocabHintsPath(match, 6);
  const [state, setState] = useState<{
    path: string | null;
    loading: boolean;
    error: boolean;
    payload: VocabHintsPayload | null;
  }>(() => ({
    path,
    loading: Boolean(path && !cache.has(path)),
    error: false,
    payload: path ? cache.get(path) ?? null : null,
  }));
  const [playingHeadword, setPlayingHeadword] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const stopAudio = useCallback(() => {
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load?.();
      } catch {
        // Ignore media teardown errors in headless/DOM environments.
      }
      audioRef.current = null;
    }
    setPlayingHeadword(null);
  }, []);

  useEffect(() => {
    if (!stopAudioRef) return;
    stopAudioRef.current = stopAudio;
    return () => {
      if (stopAudioRef.current === stopAudio) stopAudioRef.current = null;
    };
  }, [stopAudio, stopAudioRef]);

  useEffect(() => () => stopAudio(), [stopAudio]);

  useEffect(() => {
    stopAudio();
    if (!path) {
      setState({ path: null, loading: false, error: false, payload: null });
      return;
    }
    const cached = cache.get(path);
    if (cached) {
      setState({ path, loading: false, error: false, payload: cached });
      return;
    }
    const api = typeof window !== 'undefined' ? window.api : undefined;
    if (!api || typeof api.getWith !== 'function') {
      setState({ path, loading: false, error: true, payload: null });
      return;
    }
    const controller = new AbortController();
    setState({ path, loading: true, error: false, payload: null });
    Promise.resolve(
      getBrowserJsonAt('/api/advanced-vocab/hints/{code}', path, controller.signal, {
        noRedirect: true,
      }),
    )
      .then((payload) => {
        if (controller.signal.aborted) return;
        if (payload && Array.isArray(payload.items)) {
          const normalized: VocabHintsPayload = { ...payload, items: payload.items };
          cache.set(path, normalized);
          setState({ path, loading: false, error: false, payload: normalized });
        } else {
          setState({ path, loading: false, error: true, payload: null });
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setState({ path, loading: false, error: true, payload: null });
      });
    return () => {
      controller.abort();
    };
  }, [cache, path, topicKey, stopAudio]);

  if (!match || !path) return null;

  const togglePlay = (item: VocabHintItem) => {
    if (!item.audio_headword) return;
    if (playingHeadword === item.headword) {
      stopAudio();
      return;
    }
    stopAudio();
    if (typeof Audio !== 'function') return;
    const audio = new Audio(item.audio_headword);
    audioRef.current = audio;
    setPlayingHeadword(item.headword);
    audio.onended = () => {
      if (audioRef.current === audio) setPlayingHeadword(null);
    };
    audio.onerror = () => {
      if (audioRef.current === audio) setPlayingHeadword(null);
    };
    const maybePromise = audio.play?.();
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {
        if (audioRef.current === audio) setPlayingHeadword(null);
      });
    }
  };

  const title = state.payload?.title || match.code;
  const items = state.payload?.items ?? [];

  return (
    <details className="card practice-vocab-hints mb-5" data-speaking-vocab-hints={match.code}>
      <summary className="practice-vocab-hints__summary">
        <span>Từ vựng gợi ý · {title} (band 7+)</span>
      </summary>
      <div className="practice-vocab-hints__body">
        <p className="practice-vocab-hints__disclaimer">
          Gợi ý, không bắt buộc dùng. Chỉ chọn từ bạn đã hiểu.
        </p>
        {state.loading ? (
          <p className="practice-vocab-hints__status">Đang tải gợi ý từ vựng…</p>
        ) : state.error ? (
          <p className="practice-vocab-hints__status">Chưa tải được gợi ý từ vựng lúc này.</p>
        ) : (
          <ul className="practice-vocab-hints__list">
            {items.map((item) => (
              <li className="practice-vocab-hints__item" key={item.headword}>
                <div className="practice-vocab-hints__item-main">
                  <div className="practice-vocab-hints__head-row">
                    <strong className="practice-vocab-hints__headword">{item.headword}</strong>
                    {item.part_of_speech ? (
                      <span className="practice-vocab-hints__pos">({item.part_of_speech})</span>
                    ) : null}
                  </div>
                  <p className="practice-vocab-hints__meaning">{item.meaning_vi}</p>
                </div>
                {item.audio_headword ? (
                  <button
                    type="button"
                    className="practice-vocab-hints__play"
                    aria-label={`Nghe phát âm ${item.headword}`}
                    aria-pressed={playingHeadword === item.headword}
                    onClick={() => togglePlay(item)}
                  >
                    {playingHeadword === item.headword ? '■' : '▶'}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

function isPrepTimerZero(prepTimer: unknown): boolean {
  if (typeof prepTimer !== 'string') return false;
  const trimmed = prepTimer.trim();
  if (!trimmed) return false;
  if (/^0+$/.test(trimmed)) return true;
  const match = /^(\d+):(\d{2})$/.exec(trimmed);
  return match !== null && Number(match[1]) === 0 && Number(match[2]) === 0;
}

const ACTIONABLE_MIC_STATES: ReadonlySet<MicState> = new Set<MicState>([
  'prompt',
  'denied',
  'not_found',
  'busy',
  'unsupported',
]);

function Part2CueCard({
  question,
  bullets,
  reflection,
}: {
  question: ReactNode;
  bullets: string[];
  reflection?: string;
}) {
  const safeBullets = Array.isArray(bullets) ? bullets : [];
  return (
    <>
      {question ? <p className="practice-p2a-question text-sm font-semibold mb-2">{question}</p> : null}
      {safeBullets.length > 0 ? (
        <ul className="space-y-1 mb-2" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {safeBullets.map((bullet: string, index: number) => (
            <li className="ds-cue-bullet" key={`${index}:${bullet}`}>{bullet}</li>
          ))}
        </ul>
      ) : null}
      {reflection ? <p className="practice-p2a-reflection text-xs">{reflection}</p> : null}
    </>
  );
}

function ReliabilityNote({ note, id }: { note: any; id?: string }) {
  if (!note) return null;
  const low = note.tone === 'low';
  return (
    <div
      id={id}
      style={{
        background: low ? 'rgba(248,113,113,0.06)' : 'rgba(251,191,36,0.06)',
        border: `1px solid ${low ? 'rgba(248,113,113,0.22)' : 'rgba(251,191,36,0.22)'}`,
        borderLeft: `3px solid ${low ? '#f87171' : '#fbbf24'}`,
        borderRadius: 10,
        padding: '11px 14px',
        marginBottom: 14,
        fontSize: 12.5,
        lineHeight: 1.6,
        color: 'var(--ds-muted)',
      }}
    >{note.message}</div>
  );
}

function FeedbackWarnings({ warnings }: { warnings: any[] }) {
  if (!warnings?.length) return null;
  return (
    <div className="ds-result-warnings">
      {warnings.map((warning, index) => (
        <div className="ds-warning-banner" role="alert" aria-label="Cảnh báo kết quả" key={`${index}:${warning.message}`}>
          <span className="ds-warning-icon" aria-hidden="true">{warning.icon}</span>
          <p className="ds-warning-message">{warning.message}</p>
        </div>
      ))}
    </div>
  );
}

function FeedbackList({ title, items, color }: { title: string; items: string[]; color: string }) {
  if (!items?.length) return null;
  return (
    <div style={{ marginBottom: 14 }}>
      <p style={{ fontSize: 11, fontWeight: 700, color, textTransform: 'uppercase', letterSpacing: '.06em', margin: '0 0 6px' }}>{title}</p>
      <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {items.map((item, index) => <li key={`${index}:${item}`} style={{ fontSize: 13, color: 'var(--ds-text)', marginBottom: 5 }}><span style={{ color, marginRight: 6 }}>›</span>{item}</li>)}
      </ul>
    </div>
  );
}

function GrammarIssues({ issues }: { issues: any[] }) {
  if (!issues?.length) return null;
  return (
    <div style={{ marginBottom: 14 }}>
      <p style={{ fontSize: 11, fontWeight: 700, color: '#f87171', textTransform: 'uppercase', letterSpacing: '.06em', margin: '0 0 6px' }}>Lỗi ngữ pháp</p>
      <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {issues.map((issue, index) => (
          <li key={`${index}:${issue.text}`} style={{ fontSize: 13, color: 'var(--ds-text)', marginBottom: 5 }}>
            <span style={{ color: '#f87171', marginRight: 6 }}>›</span>{issue.text}
            {issue.recommendation ? <>{' '}<a
              href={issue.recommendation.href}
              target="_blank"
              rel="noopener"
              style={{ fontSize: 11, color: '#14b8a6', textDecoration: 'none', whiteSpace: 'nowrap' }}
              onClick={() => callPractice('trackGrammarResource', issue.recommendation.recId, issue.recommendation.slug)}
            >→ Học bài: {issue.recommendation.title}</a></> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function VocabRecommendations({ recommendations }: { recommendations: any[] }) {
  if (!recommendations?.length) return null;
  return (
    <section aria-label="Bài học từ lỗi từ vựng" style={{ display: 'grid', gap: 8, marginBottom: 14 }}>
      <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--av-primary)', textTransform: 'uppercase', letterSpacing: '.06em', margin: 0 }}>Học từ lỗi vừa nói</p>
      {recommendations.map((item) => <a href={item.href} target="_blank" rel="noopener" key={item.recId || item.slug} style={{ display: 'block', padding: '11px 12px', border: '1px solid rgba(20,184,166,.28)', borderRadius: 10, background: 'rgba(20,184,166,.07)', color: 'var(--ds-text)', textDecoration: 'none' }}><strong style={{ display: 'block', fontSize: 13, color: 'var(--av-primary)' }}>{item.title}</strong>{item.evidence && item.corrected ? <span style={{ display: 'grid', gap: 2, fontSize: 12, marginTop: 4 }}><span><span style={{ color: 'var(--ds-muted)' }}>Bạn đã nói: </span><s>{item.evidence}</s></span><span><span style={{ color: 'var(--ds-muted)' }}>Nên nói: </span>{item.corrected}</span></span> : null}{item.reason ? <span style={{ display: 'block', fontSize: 12, color: 'var(--ds-muted)', marginTop: 4 }}>{item.reason}</span> : null}<span style={{ display: 'block', fontSize: 11, fontWeight: 700, color: 'var(--av-primary)', marginTop: 6 }}>Mở bài học →</span></a>)}
    </section>
  );
}

function GrammarCheck({ groups, moreCount }: { groups: any[]; moreCount: number }) {
  if (!groups?.length) return null;
  return (
    <div className="ds-grammar-section">
      <p className="ds-grammar-section-head">Lỗi ngữ pháp (LanguageTool)</p>
      {groups.map((group) => (
        <div className="ds-grammar-category" key={group.category}>
          <p className="ds-grammar-category-title">{group.label}</p>
          <ul className="ds-grammar-error-list">
            {group.errors.map((error: any, index: number) => (
              <li className="ds-grammar-error-item" data-error-id={error.id} key={`${error.id}:${index}`}>
                <div className="ds-grammar-error-pair"><span className="ds-grammar-error-original">{error.original}</span><span className="ds-grammar-error-arrow" aria-hidden="true">→</span><span className="ds-grammar-error-suggestion">{error.suggestion}</span></div>
                {error.explanation ? <p className="ds-grammar-error-explanation">{error.explanation}</p> : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {moreCount > 0 ? <p className="ds-grammar-more-info">+{moreCount} lỗi khác đã được phát hiện.</p> : null}
    </div>
  );
}

function Corrections({ corrections }: { corrections: any[] }) {
  if (!corrections?.length) return null;
  return (
    <div style={{ marginBottom: 14 }}>
      <p style={{ fontSize: 11, fontWeight: 700, color: '#fb923c', textTransform: 'uppercase', letterSpacing: '.06em', margin: '0 0 8px' }}>Sửa lỗi</p>
      {corrections.map((correction, index) => <div key={`${index}:${correction.original}`} style={{ marginBottom: 10, padding: '10px 12px', background: 'var(--ds-surface)', borderRadius: 8 }}><div style={{ fontSize: 12, color: '#f87171', marginBottom: 3 }}><span style={{ opacity: .6 }}>❌ </span>{correction.original}</div><div style={{ fontSize: 12, color: '#4ade80', marginBottom: 4 }}><span style={{ opacity: .6 }}>✓ </span>{correction.corrected}</div><div style={{ fontSize: 12, color: 'var(--ds-muted)', fontStyle: 'italic' }}>{correction.explanation}</div></div>)}
    </div>
  );
}

function SampleBlock({ sample }: { sample: any }) {
  if (!sample) return null;
  const unavailable = sample.unavailable;
  return (
    <div style={{ marginTop: 16, background: unavailable ? 'rgba(148,163,184,0.10)' : 'rgba(20,184,166,0.08)', borderLeft: `3px solid ${unavailable ? '#94a3b8' : '#14b8a6'}`, borderRadius: '0 6px 6px 0', padding: '12px 14px' }}>
      <p style={{ fontSize: 11, fontWeight: 700, color: unavailable ? '#94a3b8' : '#14b8a6', textTransform: 'uppercase', letterSpacing: '.06em', margin: '0 0 7px' }}>{sample.title}</p>
      <p style={{ fontSize: 13, lineHeight: 1.7, color: unavailable ? 'var(--ds-text-secondary,#94a3b8)' : 'var(--ds-text)', margin: 0 }}>{unavailable ? 'Chưa tạo được mẫu câu trả lời phù hợp cho phần này. Bạn có thể thử lại để nhận mẫu sát với câu trả lời của mình hơn.' : sample.text}</p>
    </div>
  );
}

/** Class work saved in an earlier session that was never handed in (item 1290). */
function ExpiredWorkNote({ note }: { note?: { text: string; href: string } | null }) {
  if (!note) return null;
  return (
    <div className="ds-callout practice-warning-callout text-sm mb-4" role="note">
      <div>
        {note.text}
        {note.href ? (
          <a href={note.href} className="font-semibold" style={{ display: 'flex', alignItems: 'center', width: 'fit-content', minHeight: 44, color: 'inherit', textDecoration: 'underline' }}>Xem lại bài cũ</a>
        ) : null}
      </div>
    </div>
  );
}

function FeedbackDetails({ feedback, confidenceId }: { feedback: any; confidenceId?: string }) {
  return (
    <>
      <FeedbackWarnings warnings={feedback.warnings} />
      {feedback.kind === 'stub' ? feedback.stub?.aiUnavailable ? (
        <div style={{ background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.25)', borderRadius: 10, padding: '12px 14px' }}><p style={{ fontSize: 13, fontWeight: 600, color: '#fbbf24', margin: '0 0 4px' }}>AI chấm điểm tạm thời không khả dụng</p><p style={{ fontSize: 13, color: 'var(--ds-muted)', margin: 0 }}>Bản ghi âm và văn bản của bạn đã được lưu thành công. Chấm điểm sẽ khả dụng khi dịch vụ AI được khôi phục.</p></div>
      ) : <p style={{ fontSize: 13, fontStyle: 'italic', color: 'var(--ds-faint)' }}>Câu trả lời đã được ghi lại nhưng chưa thể chấm điểm ngay lúc này.{feedback.stub?.error ? ` (${feedback.stub.error})` : ''}</p> : null}
      {feedback.kind === 'practice' || feedback.kind === 'formal' ? <ReliabilityNote note={feedback.reliability} id={confidenceId} /> : null}
      {feedback.kind === 'formal' ? feedback.criteria.map((criterion: any) => <div style={{ marginBottom: 14 }} key={criterion.title}><p style={{ fontSize: 11, fontWeight: 700, color: '#14b8a6', textTransform: 'uppercase', letterSpacing: '.06em', margin: '0 0 5px' }}>{criterion.title}</p><p style={{ fontSize: 13, lineHeight: 1.65, color: 'var(--ds-text)', margin: 0 }}>{criterion.text}</p></div>) : null}
      {feedback.kind === 'practice' ? <FeedbackList title="Điểm mạnh" items={feedback.strengths} color="#4ade80" /> : null}
      {feedback.kind === 'formal' ? <FeedbackList title="Điểm mạnh" items={feedback.strengths} color="#4ade80" /> : null}
      <GrammarIssues issues={feedback.grammarIssues} />
      <GrammarCheck groups={feedback.grammarGroups} moreCount={feedback.grammarMoreCount} />
      {feedback.kind === 'practice' ? <FeedbackList title="Lỗi từ vựng" items={feedback.vocabularyIssues} color="#fb923c" /> : null}
      {feedback.kind === 'practice' ? <VocabRecommendations recommendations={feedback.vocabRecommendations} /> : null}
      {feedback.kind === 'formal' ? <FeedbackList title="Cần cải thiện" items={feedback.improvements} color="#fb923c" /> : null}
      <Corrections corrections={feedback.corrections} />
      <SampleBlock sample={feedback.sample} />
      {feedback.kind === 'empty' ? <p style={{ fontSize: 13, fontStyle: 'italic', color: 'var(--ds-faint)' }}>Không có nhận xét.</p> : null}
    </>
  );
}

function Transcript({ segments }: { segments: any[] }) {
  return <>{segments.map((segment, index) => segment.type === 'error' ? <mark
    className="ds-grammar-highlight"
    data-error-id={segment.id}
    data-tooltip={segment.tooltip}
    tabIndex={0}
    role="button"
    aria-label={`Lỗi ngữ pháp: ${segment.text} — gợi ý: ${segment.suggestion}`}
    key={`${segment.id}:${index}`}
  >{segment.text}</mark> : <span key={`text:${index}`}>{segment.text}</span>)}</>;
}

function GrammarResource({ resource }: { resource: any }) {
  if (!resource) return null;
  return <a href={resource.href} target="_blank" rel="noopener" onClick={() => callPractice('trackGrammarResource', resource.recId, resource.slug)} style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '14px 16px', background: 'rgba(20,184,166,0.07)', border: '1px solid rgba(20,184,166,0.28)', borderLeft: '3px solid #14b8a6', borderRadius: 14, textDecoration: 'none' }}><div style={{ flex: 1, minWidth: 0 }}><p style={{ fontSize: 13, fontWeight: 600, color: 'var(--ds-text)', margin: '0 0 3px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{resource.title}</p><p style={{ fontSize: 12, color: 'var(--ds-muted)', margin: '0 0 6px', lineHeight: 1.4 }}>{resource.summary}</p><p style={{ fontSize: 11, color: 'rgba(20,184,166,0.7)', margin: 0 }}>{resource.reason}</p></div><span style={{ flexShrink: 0, fontSize: 11, fontWeight: 700, color: '#14b8a6', background: 'rgba(20,184,166,0.14)', borderRadius: 8, padding: '5px 10px', whiteSpace: 'nowrap', alignSelf: 'center' }}>Học ngay →</span></a>;
}

function PronScoreChip({ score }: { score: any }) {
  const value = score.value;
  const color = value == null ? 'var(--ds-faint)' : value >= 75 ? '#4ade80' : value >= 55 ? '#14b8a6' : '#fb923c';
  return <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.09)', borderRadius: 10, padding: '6px 10px', minWidth: 64 }}><span style={{ fontSize: 18, fontWeight: 800, color, lineHeight: 1 }}>{value == null ? '—' : value}</span><span style={{ fontSize: 9, color: 'var(--ds-muted)', textTransform: 'uppercase', letterSpacing: '.06em', marginTop: 3 }}>{score.label}</span></div>;
}

function PronunciationAccordion({ weakWords }: { weakWords: any[] }) {
  if (!weakWords?.length) return null;
  const references = typeof window === 'undefined' ? {} : ((window as any).PronunciationDrilldown?.PHONEME_REF || {});
  return <div className="ds-accordion" data-drilldown-content><p className="ds-accordion__hint">Bấm vào mỗi từ để xem chi tiết âm cần luyện.</p>{weakWords.map((entry, occurrenceIndex) => {
    const phonemes = [...(entry.phonemes || [])].sort((a, b) => (a.score ?? 999) - (b.score ?? 999));
    const weak = phonemes.filter((phoneme) => phoneme.score != null && phoneme.score < 70).length;
    return <details className="ds-accordion__item" data-drilldown-word={entry.word} data-drilldown-index={occurrenceIndex} open={weakWords.length <= 1 || undefined} key={`${entry.word}:${occurrenceIndex}`}><summary className="ds-accordion__head"><span className="ds-accordion__word">{entry.word}</span><span className="ds-accordion__count">{weak > 0 ? `${weak} âm cần luyện` : `${phonemes.length} âm`}</span></summary><div className="ds-accordion__body">{phonemes.length ? phonemes.map((phoneme: any, index: number) => {
      const reference = (references as any)[phoneme.symbol];
      const score = phoneme.score;
      const tier = score == null || score < 60 ? 'low' : score < 80 ? 'mid' : 'high';
      const percentage = Math.max(0, Math.min(100, score == null ? 0 : score));
      return <div className="ds-phoneme" key={`${phoneme.symbol}:${index}`}><div className="ds-phoneme__row"><span className="ds-phoneme__sym">{phoneme.symbol}{reference ? <span className="ds-phoneme__ipa"> /{reference.ipa}/</span> : null}</span><span className={`ds-phoneme__score ds-phoneme__score--${tier}`}>{score == null ? '—' : Math.round(score)}/100</span></div><div className="ds-phoneme__bar"><div className={`ds-phoneme__bar-fill ds-phoneme__bar-fill--${tier}`} style={{ width: `${percentage}%` }} /></div>{reference ? <><p className="ds-phoneme__examples">Ví dụ: {reference.examples.map((example: string, exampleIndex: number) => <span key={example}>{exampleIndex ? ', ' : ''}<b>{example}</b></span>)}</p><p className="ds-phoneme__tip">{reference.tip_vn}</p></> : <p className="ds-phoneme__tip">Hướng dẫn cho âm này đang được cập nhật.</p>}</div>;
    }) : <p className="ds-phoneme__tip">Không có dữ liệu âm vị cho từ này.</p>}</div></details>;
  })}</div>;
}

function PronunciationPanel({ pronunciation }: { pronunciation: any }) {
  if (!pronunciation?.visible) return null;
  if (pronunciation.status !== 'completed') return <p style={{ fontSize: 12, color: 'var(--ds-faint)', lineHeight: 1.6, fontStyle: 'italic' }}>{pronunciation.message}</p>;
  return <div style={{ padding: '14px 16px', background: 'rgba(20,184,166,0.05)', border: '1px solid rgba(20,184,166,0.2)', borderRadius: 12 }}><div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>{pronunciation.scores.map((score: any) => <PronScoreChip score={score} key={score.label} />)}</div><p style={{ fontSize: 10, color: 'var(--ds-muted)', margin: '-4px 0 10px' }}>Điểm phát âm theo thang Azure 0–100 (khác thang band 0–9).</p>{pronunciation.summary?.length ? <ul style={{ fontSize: 12, color: 'var(--ds-text)', paddingLeft: 16, margin: '0 0 4px', lineHeight: 1.7 }}>{pronunciation.summary.map((item: string, index: number) => <li style={{ marginBottom: 4 }} key={`${index}:${item}`}>{item}</li>)}</ul> : null}{pronunciation.weakWords?.length ? <><p style={{ fontSize: 11, color: 'var(--ds-muted)', margin: '10px 0 4px' }}>Từ cần chú ý:</p><div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>{pronunciation.weakWords.map((entry: any, index: number) => entry.phonemes?.length ? <button type="button" className="ds-pron-weak-word" data-pron-idx={index} title="Xem âm cần luyện" style={{ background: 'rgba(251,146,60,0.12)', border: '1px solid rgba(251,146,60,0.3)', borderRadius: 6, padding: '2px 8px', fontSize: 11, color: '#fb923c', cursor: 'pointer' }} key={`${index}:${entry.word}`}>{entry.word} ⓘ</button> : <span style={{ background: 'rgba(251,146,60,0.12)', border: '1px solid rgba(251,146,60,0.3)', borderRadius: 6, padding: '2px 8px', fontSize: 11, color: '#fb923c' }} key={`${index}:${entry.word}`}>{entry.word}</span>)}</div><PronunciationAccordion weakWords={pronunciation.weakWords} /></> : null}</div>;
}

function TestResultCard({ card }: { card: any }) {
  const value = card.overallBand == null ? null : Number(card.overallBand);
  const color = value == null ? 'var(--av-text-muted)' : value >= 7 ? 'var(--av-success)' : value >= 6 ? 'var(--av-primary)' : value >= 5 ? 'var(--av-warning)' : 'var(--av-error)';
  return <div style={{ background: 'var(--ds-surface)', border: '1px solid var(--ds-border)', borderRadius: 14, padding: '14px 16px' }}><div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}><div style={{ flex: 1, minWidth: 0 }}><p style={{ fontSize: 10, fontWeight: 700, color: 'var(--ds-faint)', textTransform: 'uppercase', letterSpacing: '.07em', margin: '0 0 4px' }}>Part {card.part} · Câu {card.questionNumber}</p><p style={{ fontSize: 13, fontWeight: 600, color: 'var(--ds-text)', margin: 0, lineHeight: 1.45 }}>{card.questionText}</p></div><div style={{ textAlign: 'center', flexShrink: 0 }}><div style={{ fontSize: 28, fontWeight: 800, color }}>{card.overallBand ?? '—'}</div><div style={{ fontSize: 9, color: 'var(--ds-faint)', textTransform: 'uppercase', letterSpacing: '.06em' }}>band</div></div></div>{card.bands?.length ? <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '8px 0' }}><ScorePills bands={card.bands} /></div> : null}<div style={{ marginTop: 12, borderTop: '1px solid var(--ds-border)', paddingTop: 12 }}><FeedbackDetails feedback={card} /></div>{card.transcriptVisible ? <p style={{ fontSize: 12, color: 'var(--ds-muted)', margin: '8px 0 0', borderTop: '1px solid var(--ds-border)', paddingTop: 8, lineHeight: 1.5 }}><Transcript segments={card.transcriptSegments} /></p> : null}</div>;
}

function FullPronunciationPanel({ model }: { model: any }) {
  if (!model?.visible) return null;
  if (model.status === 'loading') return <div style={{ border: '1px solid rgba(20,184,166,0.15)', borderRadius: 14, padding: '20px 16px', textAlign: 'center' }}><div className="spinner" style={{ width: 22, height: 22, borderWidth: 2, margin: '0 auto 10px' }} /><p style={{ fontSize: 12, color: 'var(--ds-muted)', margin: 0 }}>Đang tổng hợp phân tích phát âm cho toàn bài...</p></div>;
  if (model.status === 'error') return <div style={{ border: '1px solid var(--ds-border)', borderRadius: 14, padding: '14px 16px' }}><p style={{ fontSize: 12, color: 'var(--ds-faint)', margin: 0, lineHeight: 1.6, fontStyle: 'italic' }}>{model.message}</p></div>;
  const overall = model.overallScore == null ? null : Math.round(model.overallScore);
  const color = overall == null ? 'var(--ds-muted)' : overall >= 75 ? '#4ade80' : overall >= 55 ? '#14b8a6' : '#fb923c';
  return <><div style={{ border: '1px solid rgba(20,184,166,0.25)', borderRadius: 14, overflow: 'hidden' }}><div style={{ background: 'rgba(20,184,166,0.08)', padding: '14px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}><div><p style={{ fontSize: 11, fontWeight: 700, color: '#14b8a6', textTransform: 'uppercase', letterSpacing: '.08em', margin: '0 0 2px' }}>Phân tích phát âm chuyên sâu</p><p style={{ fontSize: 10, color: 'var(--ds-muted)', margin: 0 }}>{model.subtitle}</p></div><div style={{ textAlign: 'center' }}><div style={{ fontSize: 32, fontWeight: 900, color, lineHeight: 1 }}>{overall ?? '—'}</div><div style={{ fontSize: 9, color: 'var(--ds-faint)', textTransform: 'uppercase', letterSpacing: '.05em' }}>/100</div></div></div><div style={{ padding: '14px 16px' }}>{model.parts.map((part: any) => part.available ? <div style={{ background: 'var(--ds-surface)', border: '1px solid var(--ds-border)', borderRadius: 10, padding: '12px 14px', marginBottom: 10 }} key={part.key}><div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}><div style={{ flex: 1, minWidth: 0 }}><p style={{ fontSize: 11, fontWeight: 700, color: '#14b8a6', margin: '0 0 2px' }}>{part.label}</p><p style={{ fontSize: 10, color: 'var(--ds-muted)', margin: 0, lineHeight: 1.4 }}>{part.selectionReason}</p>{part.segment ? <p style={{ fontSize: 10, color: 'var(--ds-faint)', margin: '2px 0 0' }}>{part.segment}</p> : null}</div><div style={{ textAlign: 'center', flexShrink: 0 }}><div style={{ fontSize: 24, fontWeight: 800, color, lineHeight: 1 }}>{part.pronunciationScore == null ? '—' : Math.round(part.pronunciationScore)}</div><div style={{ fontSize: 8, color: 'var(--ds-faint)', textTransform: 'uppercase' }}>/ 100</div></div></div><div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>{part.scores.map((score: any) => <PronScoreChip score={score} key={score.label} />)}</div>{part.lowConfidence ? <p style={{ fontSize: 10, background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.25)', borderRadius: 6, padding: '4px 8px', color: '#fbbf24', margin: '6px 0 0' }}>⚠ Phần trả lời khá ngắn — nhận xét mang tính tham khảo, bạn nên luyện nói dài hơn để được đánh giá chính xác hơn</p> : null}{part.weakWords?.length ? <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 8 }}>{part.weakWords.map((word: string) => <span style={{ background: 'rgba(251,146,60,0.1)', border: '1px solid rgba(251,146,60,0.25)', borderRadius: 5, padding: '1px 7px', fontSize: 10, color: '#fb923c' }} key={word}>{word}</span>)}</div> : null}</div> : <div style={{ background: 'var(--ds-surface)', border: '1px solid var(--ds-border)', borderRadius: 10, padding: '12px 14px', marginBottom: 10 }} key={part.key}><p style={{ fontSize: 11, fontWeight: 700, color: 'var(--ds-muted)', margin: '0 0 4px' }}>{part.label}</p><p style={{ fontSize: 11, color: 'var(--ds-faint)', margin: 0, fontStyle: 'italic' }}>Không có dữ liệu</p></div>)}</div></div><ReliabilityNote note={model.reliability} /></>;
}

function confirmEarlyStop(stopNow: boolean) {
  (window as Window & { PracticeApp?: { confirmP2EarlyStop?: (stopNow: boolean) => void } }).PracticeApp?.confirmP2EarlyStop?.(stopNow);
}

function Part2EarlyStopDialog({
  open,
  spokenText,
  minText,
}: {
  open: boolean;
  spokenText: string;
  minText: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const onContinue = useCallback(() => { confirmEarlyStop(false); }, []);

  useDialogFocus({ open, onClose: onContinue, dialogRef, initialFocusRef: continueRef });

  useLayoutEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    if (open) {
      if (!node.open) {
        if (typeof node.showModal === 'function') node.showModal();
        else node.setAttribute('open', '');
      }
      return;
    }
    if (node.open) {
      if (typeof node.close === 'function') node.close();
      else node.removeAttribute('open');
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="practice-p2-dialog"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onCancel={(event) => {
        event.preventDefault();
        onContinue();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onContinue();
      }}
    >
      <div className="practice-p2-dialog__panel">
        <h2 id={titleId} className="practice-p2-dialog__title">
          Bạn mới nói {spokenText}
        </h2>
        <p id={bodyId} className="practice-p2-dialog__body">
          Part 2 cần ít nhất {minText} mới chấm được. Nếu dừng bây giờ, bản ghi này sẽ không được gửi và bạn sẽ làm lại từ cue card.
        </p>
        <div className="practice-p2-dialog__actions">
          <button
            ref={continueRef}
            type="button"
            className="btn-primary py-3 px-4 text-sm font-bold practice-p2-dialog__btn"
            onClick={onContinue}
          >
            Nói tiếp
          </button>
          <button
            type="button"
            className="btn-ghost py-3 px-4 text-sm font-semibold practice-p2-dialog__btn"
            onClick={() => confirmEarlyStop(true)}
          >
            Dừng và làm lại
          </button>
        </div>
      </div>
    </dialog>
  );
}

export function PracticePageShell({ player }: { player: PlayerStateStore }) {
  const listenAudioRef = useRef<HTMLAudioElement>(null);
  const p2RetryAudioRef = useRef<HTMLAudioElement>(null);
  const p2bRef = useRef<HTMLDivElement>(null);
  const p2NotesRef = useRef<HTMLTextAreaElement>(null);
  const p2cStopBtnRef = useRef<HTMLButtonElement>(null);
  const focusInP2bRef = useRef(false);
  const preHandoffActivationKeysRef = useRef<Set<'Enter' | ' '>>(new Set());
  const blockCarriedStopClickRef = useRef(false);
  const stopClickClearTimerRef = useRef<number | null>(null);
  const stopHintAudioRef = useRef<(() => void) | null>(null);
  const [prepRecordingRequested, setPrepRecordingRequested] = useState(false);
  const [p2SpeakStarting, setP2SpeakStarting] = useState(false);
  const prevP2bStateRef = useRef<{
    active: boolean;
    prepExpired: boolean;
    micState: MicState;
    notesRevision: unknown;
  }>({
    active: false,
    prepExpired: false,
    micState: 'unknown',
    notesRevision: undefined,
  });
  const prevP2bLiveRef = useRef<{ active: boolean; notesRevision: unknown }>({
    active: false,
    notesRevision: undefined,
  });
  const prepResetTimerRef = useRef<number | null>(null);
  const earlySkippedRef = useRef(false);
  const [p2PrepAnnouncement, setP2PrepAnnouncement] = useState('');
  const clearPrepResetTimer = useCallback(() => {
    if (prepResetTimerRef.current !== null) {
      window.clearTimeout(prepResetTimerRef.current);
      prepResetTimerRef.current = null;
    }
  }, []);
  const subscribe = useCallback(
    (listener: () => void) => player.subscribeState(listener),
    [player],
  );
  const getSnapshot = useCallback(() => player.getStateSnapshot(), [player]);
  const activeState = useSyncExternalStore(subscribe, getSnapshot, getSnapshot) || 'loading';
  const prevActiveStateRef = useRef(activeState);
  const activeStateRef = useRef(activeState);
  activeStateRef.current = activeState;
  const subscribeView = useCallback(
    (listener: () => void) => player.subscribeView(listener),
    [player],
  );
  const getViewSnapshot = useCallback(() => player.getViewSnapshot(), [player]);
  const view = useSyncExternalStore(subscribeView, getViewSnapshot, getViewSnapshot);
  const stateClass = (name: string, className: string) =>
    `${className}${activeState === name ? ' active' : ''}`;
  const returnHref = typeof view.frame.returnHref === 'string' && view.frame.returnHref.startsWith('/')
    ? view.frame.returnHref : '/speaking';
  const returnLabel = typeof view.frame.returnLabel === 'string' && view.frame.returnLabel
    ? view.frame.returnLabel : 'Quay lại';
  const contextLabel = typeof view.frame.contextLabel === 'string' && view.frame.contextLabel
    ? view.frame.contextLabel : 'Speaking';
  const guardUnsentRecording = (event: MouseEvent<HTMLAnchorElement>) => {
    if ((window as any).PracticeApp?.canLeave?.() === false) event.preventDefault();
  };

  useEffect(() => {
    if (view.prep.listenOnly && view.prep.listenAudioUrl) return;
    const audio = listenAudioRef.current;
    if (!audio) return;
    audio.pause();
    audio.load();
  }, [view.prep.listenAudioUrl, view.prep.listenOnly]);

  useEffect(() => {
    if (view.part2.retryPlaybackUrl) return;
    const audio = p2RetryAudioRef.current;
    if (!audio) return;
    audio.pause();
    audio.load();
  }, [view.part2.retryPlaybackUrl]);

  const legacyHeader = (
    <header className="practice-header practice-context-bar sticky top-0 z-30 px-5 py-3 flex items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <Link href={returnHref} className="practice-back-link" onClick={guardUnsentRecording}><Icon name="chevron-left" />{returnLabel}</Link>
        <p className="eyebrow" style={{ margin: 0 }}>{contextLabel}</p>
      </div>
      <div className="flex items-center gap-3 min-w-0">
        <span id="hdr-info" className={`${view.header.visible ? '' : 'hidden '}text-xs font-medium truncate practice-hdr-info`}>{view.header.info}</span>
        <span id="hdr-progress" className={`${view.header.visible ? '' : 'hidden '}ds-badge ds-badge-teal`} style={{ whiteSpace: 'nowrap' }}>{view.header.progress}</span>
      </div>
    </header>
  );
  // EXAMSPEAK-0072 FR-001: the one branch point. practice-session-boot.tsx
  // decides the flag once and publishes it as `frame.examRoomMode`; off, the
  // page below renders exactly as before.
  const examRoomMode = view.frame.examRoomMode === true;
  const examRoom = examRoomMode ? speakingRoomSlots(view, activeState) : null;
  const room = examRoom?.slots ?? null;
  const fullTestGate = useFullTestGate({ attemptActive: true });
  const hintsCacheRef = useRef<Map<string, VocabHintsPayload>>(new Map());
  const explicitSessionMode = typeof view.frame.sessionMode === 'string' ? view.frame.sessionMode : '';
  const explicitExamRoomMode = typeof view.frame.examRoomSessionMode === 'string' ? view.frame.examRoomSessionMode : '';
  const isMockSitting = Boolean(view.frame.sittingId);
  const isTestOrClass = view.frame.fullTestMode === true
    || view.frame.testModeBannerVisible === true
    || view.frame.isClassAssignment === true
    || isMockSitting
    || explicitSessionMode === 'test_full'
    || explicitSessionMode === 'test_part'
    || explicitExamRoomMode === 'test_full'
    || explicitExamRoomMode === 'test_part';
  const effectiveMode = isTestOrClass
    ? 'test'
    : (explicitSessionMode || explicitExamRoomMode || 'practice');
  const badgePartMatch = /^Part\s+([123])\b/i.exec(String(view.prep.partBadge || ''));
  const derivedPart = typeof view.frame.sessionPart === 'number'
    ? view.frame.sessionPart
    : (activeState === 'p2a' || activeState === 'p2b'
      ? 2
      : (badgePartMatch ? Number(badgePartMatch[1]) : null));
  const prepTopic = activeState === 'prep'
    ? (view.prep.topic || view.frame.sessionTopic || '')
    : (activeState === 'p2a' || activeState === 'p2b'
      ? (view.part2.topic || view.frame.sessionTopic || '')
      : '');
  const normalizedTopicKey = normalizeSpeakingTopicKey(prepTopic);
  const vocabHintMatch = shouldShowSpeakingVocabHints({
    part: derivedPart,
    mode: effectiveMode,
    isClassAssignment: view.frame.isClassAssignment === true,
    topic: prepTopic,
  });
  const p2CueQuestion = String(view.part2.question || view.part2.prepQuestion || '');
  const p2bQuestion = String(view.part2.prepQuestion || view.part2.question || '');
  const p2HasCueCard = Boolean(p2CueQuestion || view.part2.bullets.length > 0 || view.part2.reflection);
  const p2SpeakNotes = String(view.part2.speakNotes || '').trim() ? String(view.part2.speakNotes) : '';
  const currentMicState = micState(view.mic?.state);
  const prepExpired = isPrepTimerZero(view.part2.prepTimer);
  const notesRevision = view.part2.notesRevision;
  const prepQuestionKey = `${String(view.prep.topic || '')}\0${String(view.prep.questionText || '')}`;
  const prevPrepQuestionKeyRef = useRef(prepQuestionKey);
  const prevP2NotesRevisionRef = useRef(notesRevision);

  useEffect(() => {
    const stopHandler = (phase?: string) => {
      stopHintAudioRef.current?.();
      if (phase === 'prep') setPrepRecordingRequested(true);
      if (phase === 'p2') setP2SpeakStarting(true);
    };
    const clearHandler = (phase?: string) => {
      if (phase === 'prep') setPrepRecordingRequested(false);
      if (phase === 'p2') setP2SpeakStarting(false);
    };
    (window as any).__averStopSpeakingVocabHintAudio = stopHandler;
    (window as any).__averClearSpeakingVocabHintVeto = clearHandler;
    return () => {
      if ((window as any).__averStopSpeakingVocabHintAudio === stopHandler) {
        delete (window as any).__averStopSpeakingVocabHintAudio;
      }
      if ((window as any).__averClearSpeakingVocabHintVeto === clearHandler) {
        delete (window as any).__averClearSpeakingVocabHintVeto;
      }
    };
  }, []);

  useEffect(() => {
    const questionChanged = prevPrepQuestionKeyRef.current !== prepQuestionKey;
    prevPrepQuestionKeyRef.current = prepQuestionKey;
    const isBlockedMic = currentMicState === 'denied'
      || currentMicState === 'not_found'
      || currentMicState === 'busy'
      || currentMicState === 'unsupported';
    const isRecorderStarting = Boolean((window as any).PracticeRecorder?.isStarting?.());
    if (activeState !== 'prep' || (questionChanged && view.prep.inlineRecordingVisible !== true)) {
      setPrepRecordingRequested(false);
    } else if (
      !isRecorderStarting
      && view.recording.substate !== 'recording'
      && view.prep.inlineRecordingVisible !== true
      && (view.recording.errorVisible === true || isBlockedMic)
    ) {
      setPrepRecordingRequested(false);
    }
  }, [
    activeState,
    currentMicState,
    prepQuestionKey,
    view.prep.inlineRecordingVisible,
    view.recording.errorVisible,
    view.recording.substate,
  ]);

  useEffect(() => {
    const revisionChanged = prevP2NotesRevisionRef.current !== notesRevision;
    prevP2NotesRevisionRef.current = notesRevision;
    const isBlockedMic = currentMicState === 'denied'
      || currentMicState === 'not_found'
      || currentMicState === 'busy'
      || currentMicState === 'unsupported';
    const isRecorderStarting = Boolean((window as any).PracticeRecorder?.isStarting?.());
    if (activeState !== 'p2b' || revisionChanged) {
      setP2SpeakStarting(false);
    } else if (!isRecorderStarting && (isBlockedMic || Boolean(view.frame.errorMessage))) {
      setP2SpeakStarting(false);
    }
  }, [activeState, currentMicState, notesRevision, view.frame.errorMessage]);

  const showPrepVocabHints = activeState === 'prep'
    && !prepRecordingRequested
    && view.prep.inlineRecordingVisible !== true
    && view.recording.substate !== 'recording';
  const showPrepFocus = activeState === 'prep'
    && view.prep.isFirstQuestion === true
    && view.prep.focusEligible === true
    && !examRoomMode
    && view.frame.fullTestMode !== true
    && !isMockSitting;
  const focusSessionId = typeof view.frame.sessionId === 'string' && view.frame.sessionId
    ? view.frame.sessionId
    : null;
  const showP2bVocabHints = activeState === 'p2b'
    && !prepExpired
    && !p2SpeakStarting
    && view.recording.substate !== 'recording';
  const speakNotesRef = useRef(view.part2.speakNotes);
  speakNotesRef.current = view.part2.speakNotes;

  useEffect(() => {
    if (!examRoomMode || activeState !== 'p2b') {
      prevP2bStateRef.current = {
        active: false,
        prepExpired: false,
        micState: currentMicState,
        notesRevision,
      };
      return;
    }

    const prev = prevP2bStateRef.current;
    const enteredFresh = !prev.active || prev.notesRevision !== notesRevision;
    const becamePrepExpired = prepExpired && (enteredFresh || !prev.prepExpired);
    const becameActionableMic = !enteredFresh
      && prev.micState !== currentMicState
      && ACTIONABLE_MIC_STATES.has(currentMicState);

    prevP2bStateRef.current = {
      active: true,
      prepExpired,
      micState: currentMicState,
      notesRevision,
    };

    if (!becamePrepExpired && !becameActionableMic) return;

    const notesEl = p2NotesRef.current;
    const notesValue = notesEl ? notesEl.value : undefined;
    if (typeof notesValue === 'string' && notesValue !== speakNotesRef.current) {
      player.updateView('part2', { speakNotes: notesValue });
    }
    notesEl?.blur();
    const micBox = p2bRef.current?.querySelector<HTMLElement>('[data-mic-state]')
      ?? p2bRef.current?.querySelector<HTMLElement>('[data-room-slot="part2-prep"]');
    micBox?.scrollIntoView?.({ block: 'nearest' });
  }, [activeState, currentMicState, examRoomMode, notesRevision, player, prepExpired]);
  useEffect(() => () => clearPrepResetTimer(), [clearPrepResetTimer]);

  const prepTimerText = view.part2.prepTimer;
  useEffect(() => {
    if (activeState !== 'p2b') {
      clearPrepResetTimer();
      prevP2bLiveRef.current = { active: false, notesRevision };
      earlySkippedRef.current = false;
      setP2PrepAnnouncement('');
      return;
    }
    const prev = prevP2bLiveRef.current;
    const entered = !prev.active || prev.notesRevision !== notesRevision;
    prevP2bLiveRef.current = { active: true, notesRevision };
    if (entered) {
      clearPrepResetTimer();
      earlySkippedRef.current = false;
      const nextMsg = prepTimerText === '0:30'
        ? 'Còn 30 giây.'
        : prepTimerText === '0:10'
          ? 'Còn 10 giây. Sau đó máy tự bắt đầu ghi âm.'
          : 'Bắt đầu 1 phút chuẩn bị. Hết giờ máy sẽ tự ghi âm.';
      if (prev.active) {
        // Re-entering prep inside p2b (notesRevision reset): keep timer in a ref so ordinary
        // prepTimerText ticks (e.g. '0:59') before timeout fires do not cancel the announcement.
        setP2PrepAnnouncement('');
        prepResetTimerRef.current = window.setTimeout(() => {
          prepResetTimerRef.current = null;
          if (!earlySkippedRef.current) setP2PrepAnnouncement(nextMsg);
        }, 0);
        return;
      }
      setP2PrepAnnouncement(nextMsg);
      return;
    }
    if (earlySkippedRef.current) return;
    if (prepTimerText === '0:30') {
      clearPrepResetTimer();
      setP2PrepAnnouncement('Còn 30 giây.');
    } else if (prepTimerText === '0:10') {
      clearPrepResetTimer();
      setP2PrepAnnouncement('Còn 10 giây. Sau đó máy tự bắt đầu ghi âm.');
    }
  }, [activeState, clearPrepResetTimer, notesRevision, prepTimerText]);

  const clearBlockTimer = useCallback(() => {
    if (stopClickClearTimerRef.current !== null) {
      window.clearTimeout(stopClickClearTimerRef.current);
      stopClickClearTimerRef.current = null;
    }
  }, []);

  const suppressCarriedStopClick = useCallback(() => {
    blockCarriedStopClickRef.current = true;
    clearBlockTimer();
    stopClickClearTimerRef.current = window.setTimeout(() => {
      blockCarriedStopClickRef.current = false;
      stopClickClearTimerRef.current = null;
    }, 0);
  }, [clearBlockTimer]);

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (activeStateRef.current !== 'p2b') return;
      const key = preHandoffKeyFromEvent(event);
      if (key) {
        preHandoffActivationKeysRef.current.add(key);
      }
    };
    const onWindowKeyUp = (event: globalThis.KeyboardEvent) => {
      const key = normalizeActivationKey(event.key);
      if (!key) return;
      preHandoffActivationKeysRef.current.delete(key);
      if (event.target !== p2cStopBtnRef.current) {
        blockCarriedStopClickRef.current = false;
      }
    };
    const onWindowBlur = () => {
      preHandoffActivationKeysRef.current.clear();
      blockCarriedStopClickRef.current = false;
      clearBlockTimer();
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    window.addEventListener('keyup', onWindowKeyUp);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown, true);
      window.removeEventListener('keyup', onWindowKeyUp);
      window.removeEventListener('blur', onWindowBlur);
      clearBlockTimer();
    };
  }, [clearBlockTimer]);

  useEffect(() => {
    const prevState = prevActiveStateRef.current;
    prevActiveStateRef.current = activeState;
    if (prevState === 'p2b' && activeState === 'p2c') {
      if (focusInP2bRef.current) {
        focusInP2bRef.current = false;
        p2cStopBtnRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    if (activeState !== 'p2b') {
      focusInP2bRef.current = false;
    }
    if (activeState !== 'p2b' && activeState !== 'p2c') {
      preHandoffActivationKeysRef.current.clear();
      blockCarriedStopClickRef.current = false;
    }
  }, [activeState]);
  const showLegacyNarrowNotice = !examRoom
    && (view.frame.fullTestMode === true || view.frame.examRoomSessionMode === 'test_full')
    && !['loading', 'error', 'completion', 'test-results'].includes(activeState)
    && fullTestGate.narrowDuringAttempt;
  const body = (
    <>
        <div id="test-mode-banner" className="practice-test-banner" style={{ display: view.frame.testModeBannerVisible ? '' : 'none' }}>
          <span className="practice-test-banner__label"><Icon name="alert-triangle" />TEST MODE — KHÔNG ĐƯỢC DỪNG GIỮA CHỪNG</span>
        </div>
        <div id="progress-bar-wrap" className="practice-progress-wrap" style={{ display: view.header.progressBarVisible ? '' : 'none' }}>
          <div id="progress-bar-label" className="practice-progress-label">{view.header.progressBarLabel}</div>
          <div className="practice-progress-rail"><div id="progress-bar-fill" className="practice-progress-fill" style={{ width: `${view.header.progressBarPercent}%` }} /></div>
        </div>

        <div id="state-loading" className={stateClass('loading', 'state flex-1 items-center justify-center flex-col gap-4')}>
          <div className="spinner" />
          <p id="loading-msg" className="practice-loading-msg text-sm">{view.frame.loadingMessage}</p>
        </div>

        <div id="state-error" className={stateClass('error', 'state flex-1 items-center justify-center flex-col gap-4 px-6')}>
          <div className="practice-error-icon"><Icon name="alert-triangle" /></div>
          <h2 className="text-lg font-bold">Đã xảy ra lỗi</h2>
          <p id="error-msg" className="practice-error-msg text-sm text-center max-w-xs">{view.frame.errorMessage}</p>
          {view.frame.retryResumeCompletionVisible && <button type="button" className="btn-primary px-5 py-2.5 text-sm font-semibold" onClick={() => callPractice('retryResumeCompletion')}>Thử hoàn tất lại</button>}
          {view.frame.retryNextPartVisible && <button type="button" className="btn-primary px-5 py-2.5 text-sm font-semibold" disabled={view.frame.writeLocked} onClick={() => callPractice('retryNextPart')}>Thử lại</button>}
          <Link href={returnHref} className="btn-ghost px-5 py-2.5 text-sm font-semibold inline-block" onClick={guardUnsentRecording}>{returnLabel}</Link>
        </div>

        <div id="state-mode-choice" className={stateClass('mode-choice', 'state block-state flex-1 av-w-read py-12 ds-fadein practice-stage practice-stage--choice')}>
          <div className="text-center mb-8">
            <p className="practice-mode-eyebrow text-xs font-bold uppercase tracking-wider mb-3">Câu hỏi sẽ được trình bày như thế nào?</p>
            <h2 className="text-xl font-bold mb-2">Chọn chế độ câu hỏi</h2>
            <p className="practice-mode-desc text-sm">Lựa chọn này áp dụng cho toàn bộ phiên luyện tập</p>
          </div>
          <div className="flex flex-col gap-4">
            <button type="button" onClick={() => callPractice('chooseModeAndStart', 'visual')} className="practice-mode-card w-full text-left px-6 py-6 rounded-2xl font-bold">
              <span className="practice-mode-card__badge">Linh hoạt</span>
              <div className="practice-mode-card__icon"><Icon name="eye" /></div>
              <div className="practice-mode-card__title">Visual</div>
              <div className="practice-mode-card__desc">Đọc câu hỏi trực tiếp trên màn hình</div>
            </button>
            <button type="button" onClick={() => callPractice('chooseModeAndStart', 'listening')} className="practice-mode-card practice-mode-card--recommended w-full text-left px-6 py-6 rounded-2xl font-bold">
              <span className="practice-mode-card__badge">Gần phòng thi thật</span>
              <div className="practice-mode-card__icon"><Icon name="volume-2" /></div>
              <div className="practice-mode-card__title practice-mode-card__title--accent">Listening</div>
              <div className="practice-mode-card__desc">Nghe câu hỏi phát ra loa — giống phòng thi thật. Câu hỏi sẽ tự phát mỗi lần.</div>
            </button>
          </div>
        </div>

        <div id="state-prep" className={stateClass('prep', 'state block-state flex-1 av-w-read py-8 ds-fadein practice-stage practice-stage--player')}>
          <ExpiredWorkNote note={view.prep.expiredWork} />
          <div id="prep-fallback-warning" className="ds-callout practice-warning-callout" style={{ display: view.prep.fallbackWarningVisible ? '' : 'none' }}>
            <Icon name="alert-triangle" /><span>AI chưa sẵn sàng — đang dùng câu hỏi dự phòng. Chất lượng có thể thấp hơn bình thường.</span>
          </div>
          <div className="flex items-center gap-2 mb-4 flex-wrap">
            <span id="prep-part-badge" className="ds-badge ds-badge-teal">{view.prep.partBadge}</span>
            <span id="prep-topic" className="practice-prep-topic text-sm font-medium">{topicLabel(view.prep.topic)}</span>
            <span id="prep-q-counter" className="practice-prep-counter ml-auto text-xs font-semibold">{view.prep.counter}</span>
          </div>
          {showPrepFocus ? <SpeakingPrepFocus sessionId={focusSessionId} eligible={showPrepFocus} /> : null}
          <div id="prep-mode-toggle" className="practice-mode-toggle flex gap-1 mb-4 p-1 rounded-xl" style={{ display: view.prep.modeToggleVisible ? '' : 'none' }}>
            <button id="prep-mode-visual" type="button" className="practice-mode-toggle__btn flex-1 py-1.5 text-xs font-semibold rounded-lg" onClick={() => callPractice('setQMode', 'visual')}><Icon name="eye" />Visual</button>
            <button id="prep-mode-listening" type="button" className="practice-mode-toggle__btn flex-1 py-1.5 text-xs font-semibold rounded-lg" onClick={() => callPractice('setQMode', 'listening')}><Icon name="volume-2" />Listening</button>
          </div>
          <div id="prep-listen-bar" style={{ display: view.prep.listeningBarVisible ? '' : 'none' }} className="mb-4 flex items-center justify-center">
            <button id="prep-play-btn" type="button" className="btn-primary practice-icon-btn px-7 py-2.5 text-sm font-bold" onClick={() => callPractice('playQuestion')}>{view.prep.playIsReplay ? '↺ ' : <Icon name="volume-2" />}{view.prep.playLabel}</button>
          </div>
          <div id="prep-q-card" className={`${view.prep.listenOnly ? 'hidden ' : ''}ds-question-card mb-5 ds-fadein`} style={{ transition: 'opacity 0.2s', opacity: view.prep.qCardOpacity }}>
            <div className="ds-q-label">Câu hỏi</div>
            <div id="prep-text-reveal" style={{ display: view.prep.revealTextVisible ? '' : 'none' }}><p id="prep-q-text" className="ds-q-text">{view.prep.questionText}</p></div>
            <button id="prep-reveal-btn" type="button" className="practice-reveal-btn w-full text-xs py-2 px-4 rounded-lg font-medium transition" style={{ display: view.prep.revealButtonVisible ? '' : 'none' }} onClick={() => callPractice('revealQuestionText')}><Icon name="eye" />Hiện câu hỏi</button>
          </div>
          <div id="prep-listen" className={`${view.prep.listenOnly ? '' : 'hidden '}ds-question-card mb-5`}>
            <div className="ds-q-label">Nghe câu hỏi</div>
            <p className="prep-listen__hint">Nghe rồi trả lời. Không có bản chữ — như trong phòng thi.</p>
            <audio ref={listenAudioRef} id="prep-listen-audio" src={view.prep.listenAudioUrl || undefined} preload="auto" controls className="prep-listen__audio" onError={() => player.updateView('prep', { listenError: 'Chưa tải được câu hỏi. Kiểm tra kết nối rồi bấm phát lại.' })} />
            <p id="prep-listen-error" className={`${view.prep.listenError ? '' : 'hidden '}prep-listen__error`}>{view.prep.listenError}</p>
          </div>
          <div id="prep-cue" className={`${view.prep.cueVisible ? '' : 'hidden '}ds-cue-card mb-6`}>
            <p className="practice-cue-card__label text-xs font-bold uppercase tracking-wider mb-3"><Icon name="clipboard-list" />Cue Card — Hãy nói về:</p>
            <div id="prep-cue-bullets" className="mb-3">{view.prep.cueBullets.map((bullet: string, index: number) => <div className="ds-cue-bullet" key={`${index}:${bullet}`}>{bullet}</div>)}</div>
            <p id="prep-cue-reflection" className="practice-cue-card__reflection text-sm italic">{view.prep.cueReflection}</p>
          </div>
          {showPrepVocabHints ? <SpeakingVocabHints match={vocabHintMatch} topicKey={normalizedTopicKey} cache={hintsCacheRef.current} stopAudioRef={stopHintAudioRef} /> : null}
          <p id="prep-instruction" className="practice-prep-instruction text-xs text-center mb-6">{view.prep.instruction}</p>
          {room?.prepMic}
          <p data-prep-resume-note="" className="practice-rec-hint text-sm text-center mb-3" style={{ display: view.prep.startButtonVisible && view.prep.resumeNote ? '' : 'none' }}>{view.prep.resumeNote}</p>
          <p data-prep-min-hint="" className="practice-rec-hint text-xs text-center mb-3" style={{ display: view.prep.startButtonVisible && view.prep.minHint ? '' : 'none' }}>{view.prep.minHint}</p>
          <button id="prep-start-btn" type="button" className="btn-primary practice-icon-btn w-full py-4 text-base" style={{ display: view.prep.startButtonVisible ? '' : 'none' }} disabled={view.frame.writeLocked} onClick={() => callPractice('goToRecording')}><Icon name="mic" />Bắt đầu ghi âm</button>
          <button data-prep-finish-graded="" type="button" className="btn-ghost w-full py-3 mt-3 text-sm font-semibold" style={{ display: view.prep.startButtonVisible && view.prep.finishGradedVisible ? '' : 'none' }} disabled={view.frame.writeLocked} onClick={() => callPractice('finishSession')}>Xem kết quả các câu đã chấm</button>
          <div id="inline-rec-section" style={{ display: view.prep.inlineRecordingVisible ? '' : 'none', marginTop: 16 }}>
            {room?.recorder}
            <div id="rec-error" role="alert" className="ds-callout practice-error-callout" style={{ display: view.recording.errorVisible ? '' : 'none' }}>{view.recording.error}</div>
            <div id="rec-idle" style={{ display: view.recording.substate === 'idle' ? '' : 'none' }}>
              <div className="text-center py-4"><div className="ds-rec-ring practice-rec-ring--idle mb-3"><Icon name="mic" className="practice-rec-ring__icon" /></div><p className="practice-rec-idle-label text-sm font-medium mb-1">Sẵn sàng ghi âm</p></div>
              <button type="button" className="btn-primary practice-icon-btn w-full py-4 text-base" disabled={view.frame.writeLocked} onClick={() => callPractice('startRecording')}><Icon name="mic" />Bắt đầu ghi âm</button>
            </div>
            <div id="rec-recording" style={{ display: view.recording.substate === 'recording' ? '' : 'none' }}>
              <div className="text-center mb-4"><div className="flex items-center justify-center gap-3 mb-2"><span className="practice-rec-dot" /><span id="rec-timer" className="practice-rec-timer text-5xl font-extrabold tabular-nums">{view.recording.timer}</span></div><p className="practice-rec-hint text-xs">Đang ghi âm — nói rõ ràng vào microphone</p><p data-rec-min-hint="" className="practice-p2c-min-hint text-xs mt-2" style={{ display: view.recording.minHint ? '' : 'none' }}>{view.recording.minHint}</p></div>
              <canvas id="rec-canvas" width="600" height="56" className="practice-rec-canvas" />
              <button type="button" className="btn-danger practice-icon-btn w-full py-4 text-sm font-bold" onClick={() => callPractice('stopRecording')}><Icon name="square" />Dừng ghi âm</button>
            </div>
            <div id="rec-recorded" style={{ display: view.recording.substate === 'recorded' ? '' : 'none' }}>
              <div className="text-center py-4"><div className="practice-rec-success"><Icon name="check-circle" /></div><p className="practice-rec-success-label text-sm font-semibold mb-1">Đã ghi âm xong!</p><p id="rec-duration-display" className="practice-rec-duration text-xs">{view.recording.duration}</p></div>
              <audio id="rec-playback" src={view.recording.playbackUrl || undefined} controls preload="metadata" className="practice-rec-playback" style={{ display: view.recording.playbackUrl ? '' : 'none', width: '100%', margin: '0 0 12px' }} />
              <p id="rec-length-hint" className="practice-rec-length-hint text-xs" style={{ display: view.recording.lengthHintVisible ? '' : 'none', textAlign: 'center', marginBottom: 12 }}>{view.recording.lengthHint}</p>
              <div className="flex gap-3">
                <button type="button" className="btn-ghost practice-icon-btn py-3 text-sm font-semibold" style={{ flex: 1 }} onClick={() => callPractice('resetRecording')}><Icon name="rotate-ccw" />Ghi lại</button>
                <button id="rec-submit-btn" type="button" disabled={view.recording.submitDisabled} aria-disabled={view.recording.submitDisabled || undefined} className="btn-primary practice-icon-btn py-3 text-sm font-bold" style={{ flex: 2 }} onClick={() => callPractice('submitRecording')}><Icon name="upload" />Nộp để chấm điểm</button>
              </div>
            </div>
          </div>
          <button id="btn-skip-followup" type="button" className="btn-ghost practice-icon-btn w-full py-3 mt-3 text-sm font-semibold" style={{ display: view.prep.skipFollowupVisible ? '' : 'none' }} onClick={() => callPractice('skipFollowup')}>Bỏ qua, xem kết quả</button>
        </div>

        <div id="state-sheet" className={stateClass('sheet', 'state block-state flex-1 av-w-read py-8')}>
          {room?.answerSheet}
          <ExpiredWorkNote note={view.sheet.expiredWork} />
          <div className="av-sheet__meter" id="sheet-meter" hidden={!view.sheet.meterVisible}>
            <div className="av-sheet__ticks" id="sheet-ticks" aria-hidden="true">
              {view.sheet.slots.map((slot: any) => <i data-state={slot.state} key={`meter:${slot.key}`} />)}
            </div>
            <p className="av-sheet__meter-count" id="sheet-meter-count" role="status">Đã lưu <strong>{view.sheet.done}/{view.sheet.total}</strong></p>
          </div>
          <div className="av-sheet" id="sheet-slots">
            {view.sheet.slots.map((slot: any) => (
              <section className="av-slot" data-state={slot.state} data-idx={slot.index} key={slot.key}>
                <span className="av-slot__spine" aria-hidden="true" />
                <div className="av-slot__body">
                  <div className="av-slot__head"><span className="av-slot__no">Câu {slot.index + 1}</span><span className="av-slot__status">{slot.status}</span></div>
                  {slot.isCueCard ? (
                    <div className="av-slot__cue">
                      <p className="av-slot__cue-question">{slot.questionText}</p>
                      <p className="av-slot__cue-label">You should say:</p>
                      <ul>{slot.cueBullets.map((bullet: string, index: number) => <li key={`${index}:${bullet}`}>{bullet}</li>)}</ul>
                      {slot.cueReflection ? <p className="av-slot__cue-reflection">{slot.cueReflection}</p> : null}
                    </div>
                  ) : (
                    <button type="button" className="av-slot__listen" disabled={!slot.audioAvailable} onClick={() => callPractice('sheetListen', slot.index)}>
                      <span className="av-slot__listen-icon" aria-hidden="true">▶</span>
                      <span>{slot.audioAvailable ? 'Nghe câu hỏi' : 'Chưa có bản đọc đề'}</span>
                      {slot.replays > 0 ? <span className="av-slot__replays">đã nghe {slot.replays} lần</span> : null}
                    </button>
                  )}
                  <div className="av-slot__actions">
                    {!view.sheet.locked ? <button type="button" className={`btn ${slot.recording ? 'btn-danger' : 'btn-secondary'}`} disabled={slot.busy || (view.frame.writeLocked && !slot.recording)} onClick={() => callPractice('sheetToggleRecording', slot.index)}>{slot.recordLabel}</button> : null}
                    {slot.canRetry ? <button type="button" className="btn btn-primary" disabled={slot.busy} onClick={() => callPractice('sheetRetrySubmission', slot.index)}>{slot.retryLabel || 'Gửi lại bản ghi'}</button> : null}
                    {slot.canReview ? <button type="button" className="btn btn-ghost" onClick={() => callPractice('sheetReview', slot.index)}>Xem nhận xét</button> : null}
                    {slot.band !== null ? <span className="av-slot__band">{Number(slot.band).toFixed(1)}</span> : null}
                  </div>
                  {slot.note ? <p className="av-slot__note" data-tone={slot.noteTone || undefined}>{slot.note}</p> : null}
                </div>
              </section>
            ))}
          </div>
          <div className="av-sheet__submit" id="sheet-submit" data-ready={String(view.sheet.ready)}><div style={{ flex: '1 1 240px' }}><span className="av-sheet__submit-note" id="sheet-submit-note">{view.sheet.submitNote}</span>{view.sheet.deadlineNote ? <p className="av-sheet__submit-note" style={{ margin: '4px 0 0' }}>{view.sheet.deadlineNote}</p> : null}</div><button className="btn btn-primary" id="btn-sheet-submit" type="button" disabled={!view.sheet.ready || view.sheet.submitting} onClick={() => callPractice('submitSheet')}>{view.sheet.submitting ? 'Đang nộp…' : view.sheet.submitLabel}</button></div>
        </div>

        <div id="state-p2a" className={stateClass('p2a', 'state block-state flex-1 av-w-read py-6 practice-stage practice-stage--part2')}>
          <ExpiredWorkNote note={view.prep.expiredWork} />
          <div className="flex items-center gap-2 mb-5"><span className="ds-badge ds-badge-teal">Part 2</span><span id="p2a-topic" className="practice-p2a-topic text-sm">{topicLabel(view.part2.topic)}</span></div>
          <div className="card practice-card--cue p-5 mb-5"><p className="practice-cue-card__label text-xs font-bold uppercase tracking-wider mb-3">Cue Card</p><p id="p2a-question" className="practice-p2a-question text-base font-semibold mb-4">{view.part2.question}</p><ul id="p2a-bullets" className="space-y-2 mb-3" style={{ listStyle: 'none', padding: 0, margin: 0 }}>{view.part2.bullets.map((bullet: string, index: number) => <li className="ds-cue-bullet" key={`${index}:${bullet}`}>{bullet}</li>)}</ul><p id="p2a-reflection" className="practice-p2a-reflection text-sm">{view.part2.reflection}</p></div>
          {activeState === 'p2a' ? <SpeakingVocabHints match={vocabHintMatch} topicKey={normalizedTopicKey} cache={hintsCacheRef.current} stopAudioRef={stopHintAudioRef} /> : null}
          <p className="practice-prep-instruction text-xs text-center mb-5">Đọc cue card kỹ, sau đó nhấn nút để bắt đầu 1 phút chuẩn bị.</p>
          <div id="p2a-submit-retry" className="ds-callout practice-error-callout mb-4" style={{ display: view.part2.retryVisible ? '' : 'none' }}><p id="p2a-submit-retry-msg" className="text-sm mb-3">{view.part2.retryMessage}</p><audio ref={p2RetryAudioRef} id="p2a-submit-retry-audio" src={view.part2.retryPlaybackUrl || undefined} controls preload="metadata" style={{ width: '100%', marginBottom: 12 }} /><div className="flex gap-3"><button type="button" className="btn-ghost py-3 text-sm font-semibold" style={{ flex: 1 }} onClick={() => callPractice('discardP2SubmissionRetry')}>Ghi lại</button><button type="button" className="btn-primary py-3 text-sm font-bold" style={{ flex: 2 }} onClick={() => callPractice('retryP2Submission')}>Gửi lại bản ghi</button></div></div>
          <div data-p2a-too-short-msg="" className="ds-callout practice-warning-callout text-sm mb-4" role={view.part2.tooShortMessage ? 'alert' : undefined} style={{ display: view.part2.tooShortMessage ? '' : 'none' }}><span aria-hidden="true">⚠</span><span>{view.part2.tooShortMessage}</span></div>
          {room?.part2Cue}
          <button id="p2a-start-btn" type="button" className="btn-primary practice-icon-btn w-full py-4 text-sm font-bold" style={{ display: view.part2.startVisible ? '' : 'none' }} disabled={view.frame.writeLocked} onClick={() => callPractice('startP2Prep')}><Icon name="play" />Bắt đầu 1 phút chuẩn bị</button>
        </div>

        <div id="state-p2b" className={stateClass('p2b', 'state block-state flex-1 av-w-read py-6 practice-stage practice-stage--part2')}
          ref={p2bRef}
          onFocus={() => {
            focusInP2bRef.current = true;
          }}
          onBlur={(event) => {
            const related = event.relatedTarget as Node | null;
            if (related !== null && !p2bRef.current?.contains(related)) {
              focusInP2bRef.current = false;
            }
          }}
        >
          <p className="practice-prep-eyebrow text-xs font-bold uppercase tracking-wider text-center mb-3">Thời gian chuẩn bị</p><p id="p2b-timer" role={activeState === 'p2b' ? 'timer' : undefined} className="practice-prep-timer text-6xl font-extrabold tabular-nums text-center mb-6" data-urgent={String(Boolean(view.part2.prepUrgent))}>{view.part2.prepTimer}</p>
          <p data-p2b-live="" className="sr-only" aria-live="polite" aria-atomic="true">{activeState === 'p2b' ? p2PrepAnnouncement : ''}</p>
          <div className="card p-4 mb-4">
            <p className="practice-card-eyebrow text-xs font-bold uppercase tracking-wider mb-2">Thẻ đề</p>
            <Part2CueCard
              question={<span id="p2b-question">{p2bQuestion}</span>}
              bullets={view.part2.bullets}
              reflection={view.part2.reflection}
            />
          </div>
          <div className="card p-4 mb-5"><p className="practice-card-eyebrow text-xs font-bold uppercase tracking-wider mb-2">Ghi chú của bạn</p><textarea ref={p2NotesRef} key={view.part2.notesRevision} id="p2b-notes" rows={4} className="practice-p2b-notes" placeholder="Ghi nhanh ý chính, từ vựng quan trọng..." /></div>
          {showP2bVocabHints ? <SpeakingVocabHints match={vocabHintMatch} topicKey={normalizedTopicKey} cache={hintsCacheRef.current} stopAudioRef={stopHintAudioRef} /> : null}
          {room?.part2Prep}
          <button
            type="button"
            className="btn-ghost w-full py-3 text-sm font-semibold"
            disabled={view.frame.writeLocked}
            onClick={() => {
              clearPrepResetTimer();
              earlySkippedRef.current = true;
              flushSync(() => {
                setP2PrepAnnouncement('');
              });
              callPractice('startP2SpeakingEarly');
            }}
          >Bỏ qua → Bắt đầu nói ngay</button>
        </div>

        <div id="state-p2c" className={stateClass('p2c', 'state block-state flex-1 av-w-read py-6 practice-stage practice-stage--part2')}>
          {room?.part2Speaking}
          <div className="practice-p2c-timer-box text-center mb-6"><div className="flex items-center justify-center gap-3 mb-2"><span className="practice-rec-dot" /><span id="p2c-timer" role={activeState === 'p2c' ? 'timer' : undefined} className="practice-rec-timer text-5xl font-extrabold tabular-nums" data-urgent={String(Boolean(view.part2.speakUrgent))}>{view.part2.speakTimer}</span></div><p className="practice-rec-hint text-xs">Đang ghi âm — nói về chủ đề trên cue card</p><p data-p2c-min-hint="" className="practice-p2c-min-hint text-xs mt-2" style={{ display: view.part2.speakMinHint ? '' : 'none' }}>{view.part2.speakMinHint}</p></div>
          {(p2HasCueCard || p2SpeakNotes) ? (
            <details data-p2c-reference="" className="card practice-p2c-reference p-4 mb-5" open>
              <summary className="practice-p2c-reference__toggle text-xs font-bold uppercase tracking-wider">Thẻ đề &amp; ghi chú</summary>
              <div className="practice-p2c-reference__body">
                {p2HasCueCard ? (
                  <div data-p2c-cue="" className="practice-p2c-cue">
                    <p className="practice-cue-card__label text-xs font-bold uppercase tracking-wider mb-2">Cue Card</p>
                    <Part2CueCard
                      question={p2CueQuestion}
                      bullets={view.part2.bullets}
                      reflection={view.part2.reflection}
                    />
                  </div>
                ) : null}
                {p2SpeakNotes ? (
                  <div data-p2c-notes="" className="practice-p2c-notes">
                    <p className="practice-card-eyebrow text-xs font-bold uppercase tracking-wider mb-1">Ghi chú của bạn (chỉ đọc)</p>
                    <p className="practice-p2c-notes__text text-sm">{p2SpeakNotes}</p>
                  </div>
                ) : null}
              </div>
            </details>
          ) : null}
          <canvas id="p2c-canvas" width="600" height="56" className="practice-rec-canvas practice-rec-canvas--p2c" />
          <button
            ref={p2cStopBtnRef}
            type="button"
            className="btn-danger practice-icon-btn practice-p2c-stop w-full py-4 text-sm font-bold"
            onPointerDown={() => {
              blockCarriedStopClickRef.current = false;
            }}
            onMouseDown={() => {
              blockCarriedStopClickRef.current = false;
            }}
            onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
              const key = normalizeActivationKey(event.key);
              if (!key) return;
              if (event.repeat || preHandoffActivationKeysRef.current.has(key)) {
                event.preventDefault();
                suppressCarriedStopClick();
                return;
              }
              blockCarriedStopClickRef.current = false;
            }}
            onKeyUp={(event: KeyboardEvent<HTMLButtonElement>) => {
              const key = normalizeActivationKey(event.key);
              if (!key) return;
              if (preHandoffActivationKeysRef.current.has(key)) {
                preHandoffActivationKeysRef.current.delete(key);
                if (key === ' ') {
                  event.preventDefault();
                  suppressCarriedStopClick();
                } else {
                  blockCarriedStopClickRef.current = false;
                }
              }
            }}
            onClick={(event) => {
              if (
                blockCarriedStopClickRef.current
                || (event.detail === 0 && preHandoffActivationKeysRef.current.size > 0)
              ) {
                blockCarriedStopClickRef.current = false;
                return;
              }
              callPractice('stopP2SpeakingEarly');
            }}
          >
            <Icon name="square" />Dừng sớm
          </button>
        </div>

        <div id="state-processing" className={stateClass('processing', 'state flex-1 items-center justify-center flex-col gap-6 px-6 text-center')}><div className="spinner" /><div><p id="processing-text" className="practice-processing-text text-base font-semibold">{view.processing.text}</p><p className="practice-processing-sub text-xs mt-2">Vui lòng không đóng trang này</p></div></div>

        <div id="state-feedback" className={stateClass('feedback', 'state block-state flex-1 av-w-read py-8 ds-fadein practice-stage practice-stage--feedback')}>
          {view.feedback.partialVisible ? <div className="ds-warning-banner" role="alert"><span className="ds-warning-icon" aria-hidden="true">⚠️</span><p className="ds-warning-message">Kết quả chỉ lưu được MỘT PHẦN — một số dữ liệu chấm chi tiết đã không lưu. Phần chấm bên dưới vẫn xem được; nếu cần đầy đủ, hãy chấm lại câu này.</p></div> : null}
          <header className="practice-feedback-header"><p className="practice-feedback-header__eyebrow">Phản hồi tức thì</p><h2>Kết quả câu trả lời</h2><p>Ưu tiên một điểm mạnh để giữ lại và một thay đổi nhỏ cho lượt nói tiếp theo.</p></header>
          <div className="practice-feedback-overview"><div id="feedback-band-wrapper" style={{ display: view.feedback.overallBand == null ? 'none' : 'block', marginBottom: 16 }}><div className="ds-band-hero"><div className="ds-section-head" style={{ marginBottom: 6 }}>Band Score</div><div id="feedback-band" className="ds-band-value">{view.feedback.overallBand}</div></div></div>
          <div id="feedback-bands-row" style={{ display: view.feedback.bands.length ? 'flex' : 'none', justifyContent: 'center', gap: 4, marginBottom: 20, flexWrap: 'wrap' }}><ScorePills bands={view.feedback.bands} /></div>
          <div className="card p-5 mb-4"><p className="practice-card-eyebrow text-xs font-bold uppercase tracking-wider mb-3">Nhận xét</p><div id="feedback-comments"><FeedbackDetails feedback={view.feedback} confidenceId="score-confidence-note" /></div></div></div>
          <div className="practice-feedback-evidence"><div id="feedback-transcript" className="card p-4 mb-4" style={{ display: view.feedback.transcriptVisible ? '' : 'none' }}><p className="practice-card-eyebrow practice-card-eyebrow--faint text-xs font-bold uppercase tracking-wider mb-2">Văn bản nhận dạng</p><p id="feedback-transcript-text" className="practice-transcript-text text-xs leading-relaxed"><Transcript segments={view.feedback.transcriptSegments} /></p></div>
          <div id="feedback-audio-section" className="practice-feedback-audio" style={{ display: view.feedback.audioVisible ? '' : 'none' }}><p className="practice-card-eyebrow practice-card-eyebrow--faint text-xs font-bold uppercase tracking-wider mb-2">Bài nói của bạn</p><div className="flex gap-2"><button type="button" className="btn-ghost practice-icon-btn py-2.5 text-xs font-semibold" style={{ flex: 1 }} onClick={() => callPractice('replayAudio')}><Icon name="volume-2" />Nghe lại</button><button type="button" className="btn-ghost practice-icon-btn py-2.5 text-xs font-semibold" style={{ flex: 1 }} onClick={() => callPractice('downloadAudio')}><Icon name="download" />Tải audio</button></div></div></div>
          <div id="grammar-resources" className="practice-feedback-divider" style={{ display: view.feedback.grammarResource ? '' : 'none' }}><div className="practice-feedback-divider__inner"><p className="practice-feedback-eyebrow text-xs font-bold uppercase tracking-wider mb-1">Mẹo ngữ pháp nhanh</p><p className="practice-feedback-sub text-xs mb-3">Dựa trên lỗi ngữ pháp trong câu trả lời vừa rồi</p><div id="grammar-resources-cards" className="flex flex-col gap-2.5"><GrammarResource resource={view.feedback.grammarResource} /></div></div></div>
          <div id="pronunciation-section" className="practice-feedback-divider" style={{ display: view.feedback.pronunciation.visible ? '' : 'none' }}><div className="practice-feedback-divider__inner"><p className="practice-feedback-eyebrow practice-feedback-eyebrow--xs">Phân tích phát âm chuyên sâu</p><p className="practice-feedback-sub practice-feedback-sub--xs">Ngoài nhận xét chung ở trên, hệ thống cũng phân tích kỹ hơn phần phát âm để bạn biết nên luyện thêm ở đâu.</p><div id="pron-loading-block" className="practice-pron-loading" style={{ display: 'none' }}><div className="spinner practice-pron-loading__spinner" /><p className="practice-pron-loading__text">Đang phân tích bài nói của bạn...</p></div><div id="pron-result-block" style={{ display: view.feedback.pronunciation.visible ? '' : 'none' }}><PronunciationPanel pronunciation={view.feedback.pronunciation} /></div></div></div>
          <div className="practice-feedback-actions flex flex-col gap-3"><button id="btn-back-sheet" type="button" className="btn-primary practice-icon-btn w-full py-3.5 text-sm" style={{ display: view.feedback.backToSheetVisible ? '' : 'none' }} onClick={() => callPractice('backToSheet')}><Icon name="arrow-left" />Quay lại phiếu làm bài</button><button id="btn-next-q" type="button" className="btn-primary practice-icon-btn w-full py-3.5 text-sm" style={{ display: view.feedback.nextVisible ? '' : 'none' }} onClick={() => callPractice('nextQuestion')}>Câu tiếp theo<Icon name="arrow-right" /></button>{view.feedback.followupError ? <p id="followup-error" className="text-xs text-center" role="alert" style={{ color: 'var(--av-error, #ef4444)', margin: 0 }}>{view.feedback.followupError}</p> : null}<button id="btn-followup" type="button" className="btn-primary practice-icon-btn w-full py-3.5 text-sm" disabled={!!view.feedback.followupLoading} style={{ display: view.feedback.followupVisible ? '' : 'none' }} onClick={() => callPractice('requestFollowup')}>{view.feedback.followupLoading ? 'Đang tạo câu hỏi…' : 'Trả lời câu hỏi nối tiếp'}</button><button id="btn-finish" type="button" className={view.feedback.followupVisible ? 'btn-ghost practice-icon-btn w-full py-3.5 text-sm' : 'btn-primary practice-icon-btn w-full py-3.5 text-sm'} style={{ display: view.feedback.finishVisible ? '' : 'none' }} onClick={() => callPractice('finishSession')}><Icon name="check" />{view.feedback.finishLabel}</button>{view.feedback.deadlineNote ? <p className="av-sheet__submit-note" style={{ margin: 0 }}>{view.feedback.deadlineNote}</p> : null}{view.feedback.finishNote ? <p data-finish-note="" className="practice-rec-hint text-xs text-center">{view.feedback.finishNote}</p> : null}</div>
        </div>

        <div id="state-completion" className={stateClass('completion', 'state flex-1 items-center justify-center flex-col gap-0 px-6 text-center practice-stage practice-stage--completion')}>
          <div className="practice-completion-check"><Icon name="check" /></div>{view.completion.eyebrowVisible !== false ? <p className="practice-completion-eyebrow">Đã ghi nhận đủ 3 Part</p> : null}<h2 id="completion-title" className="practice-completion-title">{view.completion.title}</h2><p id="completion-desc" className="practice-completion-desc">{view.completion.description}</p>
          {Array.isArray(view.completion.rejectedItems) && view.completion.rejectedItems.length > 0 ? (
            <ul id="completion-rejected-list" className="practice-completion-rejected-list">
              {view.completion.rejectedItems.map((item: { sessionId: string; questionId: string; label: string }) => (
                <li key={`${item.sessionId}:${item.questionId}`}>{item.label}</li>
              ))}
            </ul>
          ) : null}
          <div id="completion-submit-status" className={`practice-completion-submit-status is-${view.completion.statusTone}`} role="status" aria-live="polite">{view.completion.statusText}</div>
          {view.completion.reRecordVisible ? (
            <button id="completion-rerecord-btn" type="button" className="btn-primary practice-icon-btn practice-completion-retry" onClick={() => callPractice('reRecordRejectedAnswer')}>Ghi lại câu này</button>
          ) : null}
          <button id="completion-retry-btn" type="button" disabled={view.completion.retryDisabled} className="btn-primary practice-icon-btn practice-completion-retry" style={{ display: view.completion.retryVisible ? '' : 'none' }} onClick={() => callPractice('retryFullTestSubmissions')}>{view.completion.retryLabel}</button>
          <div id="completion-info" className="practice-completion-info" style={{ display: view.completion.infoVisible ? '' : 'none' }}><div className="practice-completion-info__row"><div className="practice-completion-info__icon"><Icon name="clock" /></div><div><p className="practice-completion-info__title">Kết quả sẽ có trong ít phút</p><p className="practice-completion-info__desc">Thường trong vòng 10–15 phút, band score và nhận xét đầy đủ sẽ xuất hiện tại <strong>Lịch sử buổi luyện</strong> trên Dashboard.</p></div></div><div className="practice-completion-info__row"><div className="practice-completion-info__icon"><Icon name="check-circle-2" /></div><div><p className="practice-completion-info__title">Bạn không cần ngồi chờ ở đây</p><p className="practice-completion-info__desc">Hệ thống sẽ xử lý phần còn lại. Bạn có thể quay lại hoặc luyện thêm ngay bây giờ.</p></div></div></div>
          <div id="completion-ctas" className="practice-completion-ctas" style={{ display: view.completion.ctasVisible ? '' : 'none' }}>{view.completion.resultUrl ? (<><a data-completion-result-link="true" href={view.completion.resultUrl} className="practice-completion-cta practice-completion-cta--primary">Xem kết quả tổng hợp</a><a href="/speaking#history" className="practice-completion-cta practice-completion-cta--ghost">Lịch sử buổi luyện</a><a href="/speaking" className="practice-completion-cta practice-completion-cta--ghost">Quay lại</a></>) : (<><a href="/speaking" className="practice-completion-cta practice-completion-cta--primary">Quay lại</a><a href="/speaking#history" className="practice-completion-cta practice-completion-cta--ghost">Lịch sử buổi luyện</a></>)}</div>
        </div>

        <div id="state-test-results" className={stateClass('test-results', 'state block-state flex-1 av-w-read py-8 practice-stage practice-stage--summary')}>
          <header className="practice-feedback-header"><p className="practice-feedback-header__eyebrow">Tổng kết phiên</p><h2>Kết quả bài Test</h2><p className="practice-test-results-sub">Tổng hợp tất cả câu trả lời trong buổi test</p></header>
          <div id="test-overall-wrap" className="card practice-overall-wrap p-6 mb-6 text-center"><p className="practice-overall-eyebrow text-xs font-semibold uppercase tracking-wider mb-2">Overall Band (trung bình)</p><div id="test-overall-band" className="practice-overall-band text-6xl font-bold">{view.testResults.overallBand}</div></div>
          <div id="test-results-list" className="flex flex-col gap-4 mb-6">{view.testResults.cards.map((card: any) => <TestResultCard card={card} key={card.key} />)}</div>
          <div id="full-pron-section" className="practice-full-pron-section" style={{ display: view.testResults.fullPronunciation.visible ? '' : 'none' }}><p className="practice-feedback-eyebrow practice-feedback-eyebrow--xs">Phân tích phát âm chuyên sâu</p><p className="practice-feedback-sub practice-feedback-sub--xs">Dựa trên các bài nói của bạn trong cả ba phần, hệ thống tổng hợp nhận xét phát âm để bạn thấy rõ điểm cần luyện thêm.</p><div id="full-pron-block"><FullPronunciationPanel model={view.testResults.fullPronunciation} /></div></div>
          <button id="btn-export-pdf" type="button" onClick={(event) => callPractice('downloadPDFs', event.currentTarget)} className="practice-pdf-btn practice-icon-btn w-full py-3 rounded-2xl font-bold text-sm mb-3"><Icon name="file-down" />Tải xuống báo cáo PDF</button>
          <button type="button" onClick={() => callPractice('finishSession')} className="practice-finish-btn practice-icon-btn w-full py-3 rounded-2xl font-bold text-sm">Quay lại<Icon name="arrow-right" /></button>
        </div>
    </>
  );

  // Practice Part 2 under the minimum (D-069): the same box with and without the room.
  const earlyStopDialog = (
    <Part2EarlyStopDialog
      open={Boolean(view.part2.earlyStopDialogVisible)}
      spokenText={view.part2.earlyStopSpokenText || ''}
      minText={view.part2.earlyStopMinText || ''}
    />
  );

  if (examRoom) {
    // While the room chunk loads, the page body stays mounted (same ids for
    // practice.js), without the legacy header.
    return (
      <Suspense fallback={<main className="flex-1 flex flex-col" data-exam-room-loading>{body}</main>}>
        <PracticeExamRoom view={view} activeState={activeState} mode={examRoom.mode} returnHref={returnHref}>
          {body}
          {earlyStopDialog}
        </PracticeExamRoom>
      </Suspense>
    );
  }

  return (
    <>
      {legacyHeader}

      <main className="flex-1 flex flex-col">
        {showLegacyNarrowNotice ? <FullTestNarrowNotice open minWidth={fullTestGate.minViewportPx} /> : null}
        {body}
        {earlyStopDialog}
      </main>
    </>
  );
}
