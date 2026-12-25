'use client';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';

import { Notice } from '@/components/ui/notice';
import { ResultNextSteps, type ResultExit } from '@/components/ui/result/result-next-steps';
import { useTodayNextLesson } from '@/components/ui/result/use-today-next-lesson';
import styles from '@/components/ui/result/result-sheet.module.css';
import { useAuth } from '@/lib/auth/auth-provider';
import { getAuthMeProfile, subscribeAuthMeProfile } from '@/lib/auth/auth-me-single-flight.mjs';
import { getBrowserJson } from '@/lib/browser-api';
import { openClassAssignment } from '@/lib/class-assignment-open';
import { grammarArticleExerciseHref } from '@/lib/grammar-navigation-context.mjs';
import {
  hasVietnameseText,
  pickEnglishVoice,
  splitSampleSentences,
} from '@/lib/sample-answer-speech.mjs';
import { getSessionAudioUrls, getSessionDetail } from '@/lib/session-api';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { normalizeMyClassResponse } from '@/lib/my-class-model.mjs';
import { resultExits } from '@/lib/result-next-step-model.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { speakingRateLimitNotice, type SpeakingRateLimitNotice } from '@/lib/speaking-error-notice.mjs';
import {
  awaitsCompletion,
  bandClass,
  buildSessionResult,
  grammarPracticeIndex,
  roundHalf,
} from '@/lib/speaking-session-result-model.mjs';
import {
  WEAK_WORD_AUDIO_UNAVAILABLE_COPY,
  pickLocalSpeechVoice,
  resolveRefreshedQuestionAudioUrl,
  resolveWeakWordWindow,
  type WeakWordWindow,
} from '@/lib/speaking-weak-word-playback.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { speakingResultIsRevisit, trackSpeakingResultEvent } from '@/lib/speaking-result-events';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { topicLabel } from '@/lib/speaking-topic-label.mjs';
import { weakestKps } from '@/lib/weakest-kps.mjs';

const EMPTY_AUDIO_MAP: Record<string, string> = {};

interface KeyedState<T> {
  key: string;
  value: T;
}

interface PendingVocabItem {
  id: string;
  headword?: string | null;
  definition_en?: string | null;
  definition_vi?: string | null;
  context_sentence?: string | null;
  reason?: string | null;
  session_id?: string | null;
}

interface WeakKpItem {
  ref_slug?: string | null;
  title?: string | null;
  category?: string | null;
  anchor?: string | null;
  score?: number | null;
  evidence_count?: number | null;
}

type ToastState = { id: number; message: string } | null;

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught);
}

function statusOf(caught: unknown) {
  if (!caught || typeof caught !== 'object' || !('status' in caught)) return null;
  const status = Number((caught as { status?: unknown }).status);
  return Number.isFinite(status) ? status : null;
}

function isAbort(caught: unknown) {
  return caught instanceof DOMException && caught.name === 'AbortError';
}

export function formatBand(value: unknown) {
  const rounded = roundHalf(value);
  return rounded == null ? '—' : rounded.toFixed(1);
}

export function formatDate(value: unknown) {
  if (!value) return '';
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('vi-VN', {
    day: 'numeric', month: 'long', year: 'numeric',
  }).format(date);
}

export function prettySlug(value: unknown) {
  return String(value || '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function mintUuid() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function LoadingFrame({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center py-32">
      <div className="spinner mb-4" />
      <p className="result-loading-msg text-sm">{children}</p>
    </div>
  );
}

export function SessionResultLoading() {
  return (
    <>
      <ResultHeader />
      <LoadingFrame>Đang tải kết quả…</LoadingFrame>
    </>
  );
}

function ResultHeader({
  returnHref = '/speaking', returnLabel = 'Quay lại', contextLabel = 'Speaking',
}: {
  returnHref?: string;
  returnLabel?: string;
  contextLabel?: string;
}) {
  return (
    <header className="result-header px-6 py-4">
      <div className="av-w-read flex items-center gap-4">
        <Link href={returnHref} className="result-back-link">← {returnLabel}</Link>
        <p className="eyebrow" style={{ margin: 0 }}>{contextLabel}</p>
        <span className="result-header__sep">|</span>
        <h1 className="result-header__title text-base font-semibold">Kết quả luyện tập</h1>
      </div>
    </header>
  );
}

function ErrorState({ message }: { message: string }) {
  return (
    <div className="av-w-read py-16 text-center" role="alert">
      <div className="result-error-icon" aria-hidden="true">⚠</div>
      <p className="result-error-title text-lg font-semibold mb-2">Không thể tải kết quả</p>
      <p className="result-error-msg text-sm mb-6">{message}</p>
      <a href="/speaking" className="btn-primary">Quay lại</a>
    </div>
  );
}

function SealedState() {
  return (
    <div className="av-w-read py-16 text-center" role="status">
      <div className="result-error-icon" aria-hidden="true">🔒</div>
      <p className="result-error-title text-lg font-semibold mb-2">Kết quả chưa được công bố</p>
      <p className="result-error-msg text-sm mb-6">
        Bài thi đang được niêm phong. Điểm và nhận xét sẽ xuất hiện trên trang kết quả thi thử sau khi giám khảo công bố.
      </p>
      <a href="/tests" className="btn-primary">Xem trạng thái bài thi</a>
    </div>
  );
}

function FeedbackList({ items, tone }: { items: string[]; tone: 'success' | 'warning' }) {
  if (!items.length) return <li className="av-text-faint italic text-xs">Không có dữ liệu</li>;
  return items.map((item) => (
    <li className="flex gap-2" key={item}>
      <span
        aria-hidden="true"
        style={{
          color: tone === 'success' ? 'var(--av-success)' : 'var(--av-warning)',
          marginTop: 2,
          flexShrink: 0,
        }}
      >
        ●
      </span>
      <span>{item}</span>
    </li>
  ));
}

export interface TopFix {
  text: string;
  detail?: string;
  count: number;
}

function TopFixes({ items }: { items: TopFix[] }) {
  if (!items.length) return null;
  return (
    <section className="card p-5" aria-labelledby="result-top-fixes-title">
      <h2
        className="result-card-eyebrow result-card-eyebrow--improve text-xs font-bold uppercase tracking-wider mb-3"
        id="result-top-fixes-title"
      >
        {items.length} việc cần sửa trước
      </h2>
      <ol className="result-feedback-list space-y-2 text-sm" style={{ listStyle: 'decimal', paddingLeft: '1.25rem' }}>
        {items.map((item) => (
          <li key={item.text} style={{ overflowWrap: 'anywhere' }}>
            <span>{item.text}</span>
            {item.count > 1 ? (
              <span style={{ color: 'var(--av-text-secondary)' }}> (gặp ở {item.count} câu)</span>
            ) : null}
            {item.detail ? (
              <p className="text-xs mt-1" style={{ color: 'var(--av-text-secondary)' }}>{item.detail}</p>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

function BandValue({ value, className = '' }: { value: unknown; className?: string }) {
  return <div className={`${className} ${bandClass(value)}`.trim()}>{formatBand(value)}</div>;
}

const EMPTY_PRACTICE_MAP: ReadonlyMap<string, string> = new Map();

export function trackGrammarRecommendationClick(recId: unknown) {
  const id = typeof recId === 'string' ? recId.trim() : String(recId ?? '').trim();
  if (!id || typeof window.api?.patch !== 'function') return;
  window.api.patch(`/api/grammar/recommendations/${encodeURIComponent(id)}/clicked`, {})
    .catch(() => {});
}

export function grammarPracticeHrefFor(
  practiceMap: ReadonlyMap<string, string>,
  category: unknown,
  slug: unknown,
): string {
  const cleanCategory = typeof category === 'string' ? category.trim() : '';
  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
  if (!cleanCategory || !cleanSlug) return '';
  const bankId = practiceMap.get(`${cleanCategory}/${cleanSlug}`);
  if (!bankId) return '';
  const href = grammarArticleExerciseHref(bankId, cleanCategory, cleanSlug);
  return href === '#' ? '' : href;
}

function GrammarResources({
  resources,
  practiceMap,
}: {
  resources: any[];
  practiceMap: ReadonlyMap<string, string>;
}) {
  if (!resources.length) return null;
  return (
    <section className="result-grammar-section">
      <div className="result-grammar-section__inner">
        <p className="result-card-eyebrow result-card-eyebrow--brand text-xs font-bold uppercase tracking-wider mb-1">
          Bài ngữ pháp liên quan
        </p>
        <p className="result-grammar-sub text-sm mb-4">
          Bài học ngữ pháp liên quan đến lỗi hoặc điểm cần cải thiện trong bài của bạn
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {resources.map((resource, index) => {
            const href = `/grammar/${encodeURIComponent(resource.category)}/${encodeURIComponent(resource.slug)}`
              + (resource.anchor ? `#${encodeURIComponent(resource.anchor)}` : '');
            const practiceHref = grammarPracticeHrefFor(practiceMap, resource.category, resource.slug);
            return (
              <div className="result-grammar-item" key={`${resource.slug}:${resource.anchor}`}>
                <a
                  className={`result-grammar-card result-grammar-card--${index === 0 ? 'primary' : 'secondary'}`}
                  href={href}
                  onClick={() => trackGrammarRecommendationClick(resource.recId)}
                  rel="noopener"
                  target="_blank"
                >
                  <div className="result-grammar-card__body">
                    <p className="result-grammar-card__title">{resource.title}</p>
                    {index === 0 && resource.summary ? (
                      <p className="result-grammar-card__summary">{resource.summary}</p>
                    ) : null}
                    <p className="result-grammar-card__reason">{resource.reason}</p>
                  </div>
                  {index === 0 ? (
                    <span className="result-grammar-card__cta">Học ngay →</span>
                  ) : (
                    <span className="result-grammar-card__chevron" aria-hidden="true">→</span>
                  )}
                </a>
                {practiceHref ? (
                  <a
                    className="result-grammar-practice-link"
                    href={practiceHref}
                    onClick={() => trackGrammarRecommendationClick(resource.recId)}
                  >
                    Luyện tập
                  </a>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/** The learner's weak grammar points, for both trees; empty while loading or when the call fails. */
export function useWeakKps(requestKey: string): WeakKpItem[] {
  const [state, setState] = useState<KeyedState<WeakKpItem[]> | null>(null);
  const items = state?.key === requestKey ? state.value : [];

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setState(null);
    (async () => {
      try {
        const data = await window.api.getWith<{ items?: WeakKpItem[] }>(
          '/api/me/kp-mastery?status=weak&kp_type=grammar',
          {},
          { noRedirect: true, signal: controller.signal },
        );
        if (!disposed) setState({
          key: requestKey,
          value: Array.isArray(data?.items) ? data.items : [],
        });
      } catch (caught) {
        if (!isAbort(caught) && !disposed) setState({ key: requestKey, value: [] });
      }
    })();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey]);

  return items;
}

export function KpWeakWidget({ requestKey }: { requestKey: string }) {
  const items = useWeakKps(requestKey);

  if (!items.length) return null;
  return (
    <div className="card p-5">
      <p className="result-card-eyebrow result-card-eyebrow--brand text-xs font-bold uppercase tracking-wider mb-1">
        Điểm cần luyện
      </p>
      <p className="text-sm mb-3" style={{ color: 'var(--av-text-secondary)' }}>
        {items.length} điểm ngữ pháp cần củng cố qua các buổi luyện của bạn.
      </p>
      <div style={{ marginBottom: 'var(--av-space-3)' }}>
        {weakestKps(items, 3).map((item, index) => {
          const title = item.title || prettySlug(item.ref_slug);
          const chip = (
            <span style={{
              display: 'inline-block',
              fontSize: 'var(--av-fs-xs)',
              fontWeight: 600,
              padding: '2px 10px',
              borderRadius: 999,
              margin: '0 6px 6px 0',
              color: 'var(--av-error)',
              background: 'var(--av-error-soft)',
            }}>
              {title}
            </span>
          );
          if (!item.category || !item.ref_slug) {
            return <span key={`${item.ref_slug || 'kp'}:${index}`}>{chip}</span>;
          }
          const href = `/grammar/${encodeURIComponent(item.category)}/${encodeURIComponent(item.ref_slug)}`
            + (item.anchor ? `#${encodeURIComponent(item.anchor)}` : '');
          return <a href={href} key={`${item.ref_slug}:${item.anchor || ''}`}>{chip}</a>;
        })}
      </div>
      <a
        href="/grammar/roadmap"
        style={{
          fontSize: 'var(--av-fs-sm)',
          fontWeight: 600,
          color: 'var(--av-primary)',
          textDecoration: 'none',
        }}
      >
        Xem lộ trình của bạn →
      </a>
    </div>
  );
}

/** New words waiting for "Giữ" or "Bỏ"; a write that fails puts the word back. */
export function usePendingVocab(requestKey: string, onToast: (message: string) => void) {
  const [state, setState] = useState<KeyedState<PendingVocabItem[]> | null>(null);
  const items = state?.key === requestKey ? state.value : [];

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setState(null);
    (async () => {
      try {
        const data = await window.api.getWith<PendingVocabItem[]>(
          '/api/vocabulary/bank/pending',
          {},
          { signal: controller.signal },
        );
        if (!disposed) setState({ key: requestKey, value: Array.isArray(data) ? data : [] });
      } catch (caught) {
        if (!isAbort(caught) && !disposed) setState({ key: requestKey, value: [] });
      }
    })();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey]);

  const removeOne = async (item: PendingVocabItem, action: 'confirm' | 'drop') => {
    setState((current) => current?.key === requestKey
      ? { key: requestKey, value: current.value.filter((entry) => entry.id !== item.id) }
      : current);
    try {
      await window.api.post(`/api/vocabulary/bank/pending/${encodeURIComponent(item.id)}/${action}`, {});
    } catch (caught) {
      console.error(`[result] pending vocab ${action} failed:`, caught);
      setState((current) => current?.key === requestKey && !current.value.some((entry) => entry.id === item.id)
        ? { key: requestKey, value: [item, ...current.value] }
        : current);
      onToast(action === 'confirm' ? 'Không lưu được, thử lại nhé.' : 'Không bỏ được, thử lại nhé.');
    }
  };

  const keepAll = async () => {
    const snapshot = items;
    if (!snapshot.length) return;
    setState({ key: requestKey, value: [] });
    try {
      await window.api.post('/api/vocabulary/bank/pending/bulk-confirm', {
        ids: snapshot.map((item) => item.id),
      });
    } catch (caught) {
      console.error('[result] pending vocab bulk-confirm failed:', caught);
      setState((current) => current?.key === requestKey && current.value.length === 0
        ? { key: requestKey, value: snapshot }
        : current);
      onToast('Không lưu được, thử lại nhé.');
    }
  };

  return { items, removeOne, keepAll };
}

function PendingVocabPanel({
  requestKey,
  onToast,
}: {
  requestKey: string;
  onToast: (message: string) => void;
}) {
  const { items, removeOne, keepAll } = usePendingVocab(requestKey, onToast);

  if (!items.length) return null;
  return (
    <section className="pending-panel" data-pending-panel>
      <header className="pending-panel__head">
        <h2 className="pending-panel__title">Từ vựng mới ghi nhận</h2>
        <p className="pending-panel__subtitle">Xem qua và xác nhận để lưu vào bộ từ của bạn.</p>
        <button className="pending-panel__keep-all" onClick={keepAll} type="button">
          Giữ tất cả
        </button>
      </header>
      <div className="pending-panel__list">
        {items.map((item) => (
          <div className="pending-card" key={item.id}>
            <div className="pending-card__head">
              <span className="pending-card__headword">{item.headword}</span>
            </div>
            {item.definition_en || item.definition_vi ? (
              <div className="pending-card__def">
                {item.definition_en ? <span>{item.definition_en}</span> : null}
                {item.definition_vi ? <span className="pending-card__def-vi"> · {item.definition_vi}</span> : null}
              </div>
            ) : null}
            {item.context_sentence ? <p className="pending-card__context">“{item.context_sentence}”</p> : null}
            {item.reason ? <p className="pending-card__reason">{item.reason}</p> : null}
            <div className="pending-card__actions">
              {item.session_id ? (
                <a
                  className="vocab-action vocab-action--source"
                  href={`/result?id=${encodeURIComponent(item.session_id)}`}
                  title="Xem buổi luyện tập"
                >
                  ↗ nguồn
                </a>
              ) : null}
              <button
                className="pending-card__btn pending-card__btn--keep"
                onClick={() => removeOne(item, 'confirm')}
                type="button"
              >
                Giữ
              </button>
              <button
                className="pending-card__btn pending-card__btn--drop"
                onClick={() => removeOne(item, 'drop')}
                type="button"
              >
                Bỏ
              </button>
            </div>
          </div>
        ))}
      </div>
      <p className="pending-panel__notice">💡 Tự động lưu sau 24h nếu bạn không xác nhận.</p>
    </section>
  );
}

function BulletSection({ title, items, tone }: {
  title: string;
  items: unknown;
  tone: string;
}) {
  if (!Array.isArray(items) || !items.length) return null;
  return (
    <div>
      <div className="text-xs font-semibold uppercase tracking-wider mb-1.5" style={{ color: tone }}>
        {title}
      </div>
      <ul className="space-y-1 text-sm" style={{ color: 'var(--av-text-secondary)', listStyle: 'none', padding: 0 }}>
        {items.map((item, index) => (
          <li className="flex gap-2" key={`${String(item)}:${index}`}>
            <span aria-hidden="true" style={{ color: tone, marginTop: 2, flexShrink: 0 }}>●</span>
            <span>{String(item)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function GrammarIssues({
  issues,
  recommendations,
  practiceMap,
}: {
  issues: unknown;
  recommendations: unknown;
  practiceMap: ReadonlyMap<string, string>;
}) {
  if (!Array.isArray(issues) || !issues.length) return null;
  const recMap = new Map((Array.isArray(recommendations) ? recommendations : [])
    .map((rec: any) => [String(rec?.issue || ''), rec]));
  return (
    <div>
      <div className="text-xs font-semibold uppercase tracking-wider mb-1.5" style={{ color: 'var(--av-error)' }}>
        Lỗi ngữ pháp
      </div>
      <ul className="space-y-1 text-sm" style={{ color: 'var(--av-text-secondary)', listStyle: 'none', padding: 0 }}>
        {issues.map((issue, index) => {
          const text = String(issue);
          const rec: any = recMap.get(text);
          const href = rec?.slug && rec?.category
            ? `/grammar/${encodeURIComponent(rec.category)}/${encodeURIComponent(rec.slug)}`
              + (rec.anchor ? `#${encodeURIComponent(rec.anchor)}` : '')
            : '';
          const practiceHref = grammarPracticeHrefFor(practiceMap, rec?.category, rec?.slug);
          return (
            <li className="flex gap-2" key={`${text}:${index}`}>
              <span aria-hidden="true" style={{ color: 'var(--av-error)', marginTop: 2, flexShrink: 0 }}>●</span>
              <span>
                {text}
                {href ? (
                  <>{' '}<a
                    href={href}
                    onClick={() => trackGrammarRecommendationClick(rec?.rec_id)}
                    rel="noopener"
                    style={{ color: 'var(--av-info)', fontSize: 11, textDecoration: 'underline', opacity: 0.85 }}
                    target="_blank"
                  >
                    → {rec.title || rec.slug}
                  </a></>
                ) : null}
                {practiceHref ? (
                  <>{' '}<a
                    href={practiceHref}
                    onClick={() => trackGrammarRecommendationClick(rec?.rec_id)}
                    style={{ color: 'var(--av-primary)', fontSize: 11, fontWeight: 600, textDecoration: 'underline' }}
                  >
                    Luyện tập
                  </a></>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function vocabRecommendationItems(recommendations: unknown) {
  return (Array.isArray(recommendations) ? recommendations : [])
    .slice(0, 2)
    .map((item: any) => {
      const slug = String(item?.unit_slug || '').trim();
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return null;
      return {
        id: String(item?.rec_id || slug),
        slug,
        title: String(item?.title || slug),
        reason: String(item?.reason_vi || ''),
        evidence: String(item?.evidence || ''),
        corrected: String(item?.corrected || ''),
      };
    })
    .filter(Boolean) as Array<{
      id: string; slug: string; title: string; reason: string;
      evidence: string; corrected: string;
    }>;
}

function VocabRecommendations({ recommendations }: { recommendations: unknown }) {
  const items = vocabRecommendationItems(recommendations);
  if (!items.length) return null;
  return (
    <section aria-label="Bài học từ lỗi từ vựng" style={{ display: 'grid', gap: 8 }}>
      <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--av-primary)' }}>
        Học từ lỗi vừa nói
      </div>
      {items.map((item) => <a
        href={`/vocabulary/learn/${encodeURIComponent(item.slug)}?recommendation=${encodeURIComponent(item.id)}`}
        key={item.id}
        rel="noopener"
        style={{ display: 'block', padding: '11px 12px', border: '1px solid var(--av-border-subtle)', borderLeft: '3px solid var(--av-primary)', borderRadius: 8, background: 'var(--av-surface-card)', color: 'var(--av-text-primary)', textDecoration: 'none' }}
        target="_blank"
      >
        <strong className="text-sm" style={{ color: 'var(--av-primary)' }}>{item.title}</strong>
        {item.evidence && item.corrected ? <span className="text-xs" style={{ display: 'grid', gap: 2, marginTop: 4 }}><span><span style={{ color: 'var(--av-text-muted)' }}>Bạn đã nói: </span><s>{item.evidence}</s></span><span><span style={{ color: 'var(--av-text-muted)' }}>Nên nói: </span>{item.corrected}</span></span> : null}
        {item.reason ? <span className="text-xs" style={{ display: 'block', color: 'var(--av-text-muted)', marginTop: 4 }}>{item.reason}</span> : null}
        <span className="text-xs" style={{ display: 'block', color: 'var(--av-primary)', fontWeight: 700, marginTop: 6 }}>Mở bài học →</span>
      </a>)}
    </section>
  );
}

function Corrections({ corrections }: { corrections: unknown }) {
  if (!Array.isArray(corrections) || !corrections.length) return null;
  return (
    <div>
      <div className="text-xs font-semibold uppercase tracking-wider mb-2" style={{ color: 'var(--av-warning)' }}>
        Sửa lỗi
      </div>
      {corrections.map((correction: any, index) => (
        <div
          key={`${String(correction?.original || '')}:${index}`}
          style={{
            padding: '10px 12px',
            background: 'var(--av-surface-card)',
            border: '1px solid var(--av-border-subtle)',
            borderRadius: 8,
            marginBottom: 8,
          }}
        >
          <div className="text-sm mb-1" style={{ color: 'var(--av-error)' }}>❌ {correction?.original}</div>
          <div className="text-sm mb-1" style={{ color: 'var(--av-success)' }}>✓ {correction?.corrected}</div>
          <div className="text-xs italic" style={{ color: 'var(--av-text-muted)' }}>{correction?.explanation}</div>
        </div>
      ))}
    </div>
  );
}

function Transcript({ segments }: { segments: any[] }) {
  if (!segments.length) return null;
  return (
    <div>
      <div className="text-xs font-semibold av-text-muted uppercase tracking-wider mb-1.5">Bản ghi lời nói</div>
      <div className="transcript-block text-sm">
        {segments.map((segment, index) => segment.kind === 'error' ? (
          <mark
            aria-label={`Lỗi ngữ pháp: ${segment.text} — gợi ý: ${segment.suggestion}`}
            className="ds-grammar-highlight"
            data-error-id={segment.id}
            data-tooltip={`${segment.suggestion || '(?)'}${segment.explanation ? ` • ${segment.explanation}` : ''}`}
            key={`${segment.id}:${index}`}
            role="button"
            tabIndex={0}
          >
            {segment.text}
          </mark>
        ) : <span key={`text:${index}`}>{segment.text}</span>)}
      </div>
    </div>
  );
}

function GrammarCheck({ groups, moreCount }: { groups: any[]; moreCount: number }) {
  if (!groups.length) return null;
  return (
    <div className="ds-grammar-section">
      <p className="ds-grammar-section-head">Lỗi ngữ pháp (LanguageTool)</p>
      {groups.map((group) => (
        <div className="ds-grammar-category" key={group.category}>
          <p className="ds-grammar-category-title">{group.label}</p>
          <ul className="ds-grammar-error-list">
            {group.errors.map((error: any, index: number) => (
              <li className="ds-grammar-error-item" data-error-id={error.id} key={`${error.id}:${index}`}>
                <div className="ds-grammar-error-pair">
                  <span className="ds-grammar-error-original">{error.original}</span>
                  <span className="ds-grammar-error-arrow" aria-hidden="true">→</span>
                  <span className="ds-grammar-error-suggestion">{error.suggestion}</span>
                </div>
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

function scoreTone(score: unknown) {
  const value = Number(score);
  if (!Number.isFinite(value)) return 'var(--av-text-muted)';
  if (value >= 75) return 'var(--av-success)';
  if (value >= 55) return 'var(--av-warning)';
  return 'var(--av-error)';
}

function PronunciationWordDetails({
  defaultExpanded,
  word,
  children,
}: {
  defaultExpanded: boolean;
  word: string;
  children: ReactNode;
}) {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    if (defaultExpanded && detailsRef.current) detailsRef.current.open = true;
  }, [defaultExpanded]);
  return (
    <details
      className="ds-accordion__item"
      data-drilldown-word={word}
      ref={detailsRef}
    >
      {children}
    </details>
  );
}

function readSpeechSynthesisVoices(synth: SpeechSynthesis | null | undefined): SpeechSynthesisVoice[] {
  if (!synth || typeof synth.speak !== 'function' || typeof synth.getVoices !== 'function') return [];
  if (typeof SpeechSynthesisUtterance !== 'function') return [];
  try {
    const list = synth.getVoices();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const speechVoiceListeners = new Set<() => void>();
let detachSpeechVoicesSource: (() => void) | null = null;

function subscribeSpeechSynthesisVoices(listener: () => void): () => void {
  speechVoiceListeners.add(listener);
  if (!detachSpeechVoicesSource && typeof window !== 'undefined') {
    const synth = window.speechSynthesis;
    const notify = () => {
      speechVoiceListeners.forEach((cb) => cb());
    };
    if (synth && typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', notify);
      detachSpeechVoicesSource = () => {
        synth.removeEventListener?.('voiceschanged', notify);
      };
    } else if (synth && 'onvoiceschanged' in synth) {
      const prev = synth.onvoiceschanged;
      const handler: typeof synth.onvoiceschanged = function (event) {
        if (typeof prev === 'function') prev.call(this, event);
        notify();
      };
      synth.onvoiceschanged = handler;
      detachSpeechVoicesSource = () => {
        if (synth.onvoiceschanged === handler) synth.onvoiceschanged = prev ?? null;
      };
    }
  }
  return () => {
    speechVoiceListeners.delete(listener);
    if (speechVoiceListeners.size === 0 && detachSpeechVoicesSource) {
      const detach = detachSpeechVoicesSource;
      detachSpeechVoicesSource = null;
      detach();
    }
  };
}

function useSpeechSynthesisVoices(): SpeechSynthesisVoice[] {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  useEffect(() => {
    const sync = () => setVoices(
      readSpeechSynthesisVoices(typeof window !== 'undefined' ? window.speechSynthesis : undefined),
    );
    sync();
    return subscribeSpeechSynthesisVoices(sync);
  }, []);
  return voices;
}

/** Weak words of one answer with their playable window; null until ready or when there is nothing to show. */
export function usePronunciationDrill(response: any, questionPart: number | null) {
  const payload: unknown = response?.pronunciation_payload;
  const [ready, setReady] = useState(false);
  const voices = useSpeechSynthesisVoices();
  useEffect(() => {
    let disposed = false;
    whenGlobalReady(
      () => Boolean((window as any).PronunciationDrilldown?.extractWeakWordsFromPayload),
      'PronunciationDrilldown (session result)',
    ).then((ok) => { if (!disposed) setReady(ok); });
    return () => { disposed = true; };
  }, []);
  if (!payload || !ready) return null;
  const drill = (window as any).PronunciationDrilldown;
  const extracted = drill.extractWeakWordsFromPayload(payload);
  if (!extracted?.legacy && !extracted?.weakWords?.length) return null;
  const weakWords = Array.isArray(extracted.weakWords) ? extracted.weakWords : [];
  const weakWordEntries: Array<{ word: any; wordIndex: number; window: WeakWordWindow | null }> = weakWords.map(
    (word: any, wordIndex: number) => ({
      word,
      wordIndex,
      window: resolveWeakWordWindow(response, word, { questionPart }),
    }),
  );
  return {
    drill,
    legacy: Boolean(extracted.legacy),
    weakWordEntries,
    hasPlayableWeakWord: weakWordEntries.some((entry) => entry.window !== null),
    sampleVoice: pickLocalSpeechVoice(voices, response?.pronunciation_locale),
  };
}

function PronunciationDrilldown({
  response,
  questionId,
  questionPart,
  audioUrl,
  activeAudio,
  audioKeyPrefix,
  onPlayWord,
  onSpeakSample,
}: {
  response: any;
  questionId: string;
  questionPart: number | null;
  audioUrl: string;
  activeAudio: string;
  audioKeyPrefix: string;
  onPlayWord: (key: string, qId: string, url: string, window: WeakWordWindow) => void;
  onSpeakSample: (word: string, locale?: string) => void;
}) {
  const data = usePronunciationDrill(response, questionPart);
  if (!data) return null;
  const { drill, legacy, weakWordEntries, hasPlayableWeakWord, sampleVoice } = data;
  return (
    <div className="result-pron-drilldown" style={{ marginTop: 10 }}>
      <div className="text-xs font-semibold uppercase tracking-wider mb-1.5" style={{ color: 'var(--av-primary)' }}>
        Phân tích phát âm chuyên sâu
      </div>
      {legacy ? (
        <p className="text-sm" data-drilldown-legacy style={{ color: 'var(--av-text-secondary)' }}>
          Phân tích phát âm chuyên sâu chưa khả dụng cho phiên này — các phiên luyện tập gần đây sẽ có nhận xét chi tiết hơn.
        </p>
      ) : (
        <div className="ds-accordion" data-drilldown-content>
          <p className="ds-accordion__hint">Bấm vào mỗi từ để xem chi tiết âm cần luyện.</p>
          {hasPlayableWeakWord && !audioUrl ? (
            <p className="result-weak-word__notice" role="status">
              {WEAK_WORD_AUDIO_UNAVAILABLE_COPY}
            </p>
          ) : null}
          {weakWordEntries.map(({ word, wordIndex, window: wordWindow }) => {
            const phonemes = Array.isArray(word.phonemes)
              ? word.phonemes.slice().sort((a: any, b: any) => (a.score ?? 999) - (b.score ?? 999))
              : [];
            const weakCount = phonemes.filter((phoneme: any) => phoneme.score != null && phoneme.score < 70).length;
            const wordText = String(word.word || '').trim();
            const wordLabelId = `${audioKeyPrefix}-word-${wordIndex}`;
            const audioKey = `${audioKeyPrefix}:${wordIndex}`;
            const isPlaying = activeAudio === audioKey;
            return (
              <div className="result-weak-word" key={`${word.word}:${wordIndex}`}>
                <PronunciationWordDetails
                  defaultExpanded={weakWordEntries.length <= 1}
                  word={String(word.word || '')}
                >
                  <summary className="ds-accordion__head">
                    <span className="ds-accordion__word" id={wordLabelId}>{word.word}</span>
                    <span className="ds-accordion__count">
                      {weakCount ? `${weakCount} âm cần luyện` : `${phonemes.length} âm`}
                    </span>
                  </summary>
                  <div className="ds-accordion__body">
                    {phonemes.length ? phonemes.map((phoneme: any, index: number) => {
                      const ref = drill.PHONEME_REF?.[phoneme.symbol];
                      const value = Number(phoneme.score);
                      const percent = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
                      const tier = value < 60 ? 'low' : value < 80 ? 'mid' : 'high';
                      return (
                        <div className="ds-phoneme" key={`${phoneme.symbol}:${index}`}>
                          <div className="ds-phoneme__row">
                            <span className="ds-phoneme__sym">
                              {phoneme.symbol}{ref ? <span className="ds-phoneme__ipa"> /{ref.ipa}/</span> : null}
                            </span>
                            <span className={`ds-phoneme__score ds-phoneme__score--${tier}`}>
                              {Number.isFinite(value) ? Math.round(value) : '—'}/100
                            </span>
                          </div>
                          <div className="ds-phoneme__bar">
                            <div className={`ds-phoneme__bar-fill ds-phoneme__bar-fill--${tier}`} style={{ width: `${percent}%` }} />
                          </div>
                          {ref ? (
                            <>
                              <p className="ds-phoneme__examples">Ví dụ: {ref.examples.join(', ')}</p>
                              <p className="ds-phoneme__tip">{ref.tip_vn}</p>
                            </>
                          ) : <p className="ds-phoneme__tip">Hướng dẫn cho âm này đang được cập nhật.</p>}
                        </div>
                      );
                    }) : <p className="ds-phoneme__tip">Không có dữ liệu âm vị cho từ này.</p>}
                  </div>
                </PronunciationWordDetails>
                {wordWindow || wordText ? (
                  <div className="result-weak-word__actions">
                    {wordWindow ? (
                      <button
                        aria-describedby={wordLabelId}
                        aria-label={wordText ? `Nghe đoạn mình nói từ ${wordText}` : 'Nghe đoạn mình nói'}
                        aria-pressed={isPlaying}
                        className="result-weak-word__btn"
                        disabled={!audioUrl}
                        onClick={() => {
                          if (audioUrl) onPlayWord(audioKey, questionId, audioUrl, wordWindow);
                        }}
                        type="button"
                      >
                        {isPlaying ? '■ Dừng' : '▶ Mình nói'}
                      </button>
                    ) : null}
                    {wordText ? (
                      <button
                        aria-describedby={wordLabelId}
                        className="result-weak-word__btn"
                        disabled={!sampleVoice}
                        onClick={() => {
                          if (sampleVoice) onSpeakSample(wordText, response?.pronunciation_locale);
                        }}
                        type="button"
                      >
                        ▶ Nghe mẫu
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Same sentence as backend routers/grading.py `_PRON_NOT_SAMPLED_FEEDBACK` (#3461, D-396).
export const PRON_NOT_SAMPLED_NOTE =
  'Câu này không được chọn để chấm phát âm: mỗi phiên chỉ chấm phát âm trên một câu trả lời đủ dài.';

function Pronunciation({
  response,
  questionId,
  questionPart,
  audioUrl,
  activeAudio,
  audioKeyPrefix,
  onPlayWord,
  onSpeakSample,
  notSampledNoteShownElsewhere = false,
}: {
  response: any;
  questionId: string;
  questionPart: number | null;
  audioUrl: string;
  activeAudio: string;
  audioKeyPrefix: string;
  onPlayWord: (key: string, qId: string, url: string, window: WeakWordWindow) => void;
  onSpeakSample: (word: string, locale?: string) => void;
  notSampledNoteShownElsewhere?: boolean;
}) {
  if (response?.pronunciation_status !== 'completed' || response?.pronunciation_score == null) {
    // D-409: an answer the session did not pick for its one pronunciation sample says so,
    // unless the mock-mode Pronunciation feedback above already carries that sentence.
    if (response?.pronunciation_sample_scope === 'not_sampled' && !notSampledNoteShownElsewhere) {
      return (
        <p className="text-sm italic" style={{ color: 'var(--av-text-secondary)' }}>
          {PRON_NOT_SAMPLED_NOTE}
        </p>
      );
    }
    return null;
  }
  const scores = [
    ['Overall', response.pronunciation_score],
    ['Fluency', response.pronunciation_fluency],
    ['Accuracy', response.pronunciation_accuracy],
    ['Complete', response.pronunciation_completeness],
  ].filter(([, value]) => value != null);
  return (
    <>
      <div className="result-pron-block">
        <div className="result-pron-block__eyebrow">Phân tích phát âm · thang 0–100, khác thang band 0–9</div>
        <div className="result-pron-block__pills">
          {scores.map(([label, value]) => (
            <span
              key={String(label)}
              style={{
                fontSize: 11,
                padding: '3px 9px',
                borderRadius: 999,
                fontWeight: 600,
                background: 'var(--av-surface-card)',
                color: scoreTone(value),
              }}
            >
              {label}: {Number(value).toFixed(0)}
            </span>
          ))}
        </div>
        {Array.isArray(response.pronunciation_summary) && response.pronunciation_summary.length ? (
          <ul style={{ margin: '8px 0 0', padding: 0, listStyle: 'none' }}>
            {response.pronunciation_summary.map((line: unknown, index: number) => (
              <li key={`${String(line)}:${index}`} style={{ fontSize: 12, color: 'var(--av-text-secondary)', lineHeight: 1.5, padding: '2px 0' }}>
                • {String(line)}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <PronunciationDrilldown
        activeAudio={activeAudio}
        audioKeyPrefix={`weak:${audioKeyPrefix}`}
        audioUrl={audioUrl}
        onPlayWord={onPlayWord}
        onSpeakSample={onSpeakSample}
        questionId={questionId}
        questionPart={questionPart}
        response={response}
      />
    </>
  );
}

const hasTextValue = (val: unknown) => (typeof val === 'string' ? val.trim().length > 0 : Boolean(val));
const hasArrayItems = (val: unknown) => Array.isArray(val) && val.length > 0;

export function hasDetailedFeedback(feedback: any): boolean {
  if (!feedback || typeof feedback !== 'object') return false;
  return Boolean(
    hasTextValue(feedback.fc_feedback)
    || hasTextValue(feedback.lr_feedback)
    || hasTextValue(feedback.gra_feedback)
    || hasTextValue(feedback.p_feedback)
    || hasArrayItems(feedback.strengths)
    || hasArrayItems(feedback.improvements)
    || hasTextValue(feedback.improved_response)
    || hasArrayItems(feedback.grammar_issues)
    || hasArrayItems(feedback.vocabulary_issues)
    || hasArrayItems(feedback.pronunciation_issues)
    || hasArrayItems(feedback.corrections)
    || hasTextValue(feedback.sample_answer),
  );
}

let activeSampleSpeechOwner: symbol | null = null;
const sampleSpeechOwnerListeners = new Set<(nextOwner: symbol | null) => void>();

function claimSampleSpeechOwner(owner: symbol | null) {
  activeSampleSpeechOwner = owner;
  for (const listener of sampleSpeechOwnerListeners) listener(owner);
}

function releaseSampleSpeechOwner(owner: symbol): boolean {
  if (activeSampleSpeechOwner !== owner) return false;
  activeSampleSpeechOwner = null;
  return true;
}

const WEAK_WORD_SPEECH_OWNER = Symbol('weak-word-speech');

type SampleSpeechProps = {
  text: string;
  onAnalytics: (kind: 'listen' | 'shadow', sentences: number) => void;
  onBeforePlay?: () => void;
};

/** Reads the sample answer aloud with an on-device voice: all of it, or one sentence at a time. */
export function useSampleSpeech({ text, onAnalytics, onBeforePlay }: SampleSpeechProps) {
  const sentences = useMemo(() => splitSampleSentences(text), [text]);
  const blockedByLanguage = useMemo(() => hasVietnameseText(text), [text]);
  const [voice, setVoice] = useState<SpeechSynthesisVoice | null>(null);
  const [mode, setMode] = useState<'idle' | 'listen' | 'shadow'>('idle');
  const [shadowIndex, setShadowIndex] = useState(0);
  const runIdRef = useRef(0);
  const ownerRef = useRef<symbol | null>(null);
  if (!ownerRef.current) ownerRef.current = Symbol('sample-speech');

  const stopSpeech = useCallback(() => {
    runIdRef.current += 1;
    if (ownerRef.current && releaseSampleSpeechOwner(ownerRef.current)) {
      if (typeof window !== 'undefined' && typeof window.speechSynthesis?.cancel === 'function') {
        window.speechSynthesis.cancel();
      }
    }
    setMode('idle');
  }, []);

  useEffect(() => {
    const owner = ownerRef.current;
    const onOwnerChange = (nextOwner: symbol | null) => {
      if (nextOwner !== owner) {
        runIdRef.current += 1;
        setMode('idle');
      }
    };
    sampleSpeechOwnerListeners.add(onOwnerChange);
    return () => {
      sampleSpeechOwnerListeners.delete(onOwnerChange);
    };
  }, []);

  useEffect(() => {
    if (!sentences.length || blockedByLanguage) {
      setVoice(null);
      return undefined;
    }
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    if (!synth || typeof synth.speak !== 'function' || typeof synth.getVoices !== 'function') {
      setVoice(null);
      return undefined;
    }

    const resolveVoice = () => pickEnglishVoice(synth.getVoices());
    const immediate = resolveVoice();
    if (immediate) {
      setVoice(immediate);
      return undefined;
    }

    let settled = false;
    let timerId: number | null = null;
    const onVoicesChanged = () => {
      const matched = resolveVoice();
      if (!matched || settled) return;
      settled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      synth.removeEventListener?.('voiceschanged', onVoicesChanged);
      setVoice(matched);
    };

    synth.addEventListener?.('voiceschanged', onVoicesChanged);
    timerId = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      synth.removeEventListener?.('voiceschanged', onVoicesChanged);
      const late = resolveVoice();
      if (late) setVoice(late);
    }, 1000);

    return () => {
      settled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      synth.removeEventListener?.('voiceschanged', onVoicesChanged);
    };
  }, [sentences, blockedByLanguage]);

  useEffect(() => {
    const onPageHide = () => stopSpeech();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') stopSpeech();
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      runIdRef.current += 1;
      if (ownerRef.current && releaseSampleSpeechOwner(ownerRef.current)) {
        if (typeof window !== 'undefined' && typeof window.speechSynthesis?.cancel === 'function') {
          window.speechSynthesis.cancel();
        }
      }
    };
  }, [stopSpeech]);

  const speakSentence = useCallback((sentence: string, onDone?: () => void) => {
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    if (!synth || typeof synth.speak !== 'function' || !voice || voice.localService !== true) return;
    const UtteranceCtor = typeof window.SpeechSynthesisUtterance === 'function'
      ? window.SpeechSynthesisUtterance
      : null;
    const utterance = UtteranceCtor
      ? new UtteranceCtor(sentence)
      : ({ text: sentence, lang: '', rate: 1, voice: null } as unknown as SpeechSynthesisUtterance);
    utterance.voice = voice;
    utterance.lang = voice.lang || 'en-GB';
    utterance.rate = 0.9;
    if (onDone) {
      utterance.onend = onDone;
      utterance.onerror = onDone;
    }
    synth.speak(utterance);
  }, [voice]);

  const startListen = () => {
    const synth = window.speechSynthesis;
    if (!synth || !voice || voice.localService !== true || !sentences.length) return;
    if (mode === 'listen') {
      stopSpeech();
      return;
    }
    onBeforePlay?.();
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    claimSampleSpeechOwner(ownerRef.current);
    synth.cancel?.();
    setMode('listen');
    onAnalytics('listen', sentences.length);
    sentences.forEach((sentence, index) => {
      const isLast = index === sentences.length - 1;
      speakSentence(sentence, isLast ? () => {
        if (runIdRef.current === runId) {
          if (ownerRef.current) releaseSampleSpeechOwner(ownerRef.current);
          setMode('idle');
        }
      } : undefined);
    });
  };

  const startShadow = () => {
    const synth = window.speechSynthesis;
    if (!synth || !voice || voice.localService !== true || !sentences.length) return;
    onBeforePlay?.();
    runIdRef.current += 1;
    claimSampleSpeechOwner(ownerRef.current);
    synth.cancel?.();
    setMode('shadow');
    setShadowIndex(0);
    onAnalytics('shadow', sentences.length);
    speakSentence(sentences[0]);
  };

  const replayShadowSentence = () => {
    const synth = window.speechSynthesis;
    if (!synth || !voice || voice.localService !== true || !sentences[shadowIndex]) return;
    onBeforePlay?.();
    claimSampleSpeechOwner(ownerRef.current);
    synth.cancel?.();
    speakSentence(sentences[shadowIndex]);
  };

  const nextShadowSentence = () => {
    const nextIdx = shadowIndex + 1;
    if (nextIdx >= sentences.length) {
      stopSpeech();
      return;
    }
    onBeforePlay?.();
    claimSampleSpeechOwner(ownerRef.current);
    setShadowIndex(nextIdx);
    window.speechSynthesis?.cancel?.();
    speakSentence(sentences[nextIdx]);
  };

  const canSpeak = Boolean(voice?.localService === true && sentences.length && !blockedByLanguage);
  return {
    canSpeak, sentences, mode, shadowIndex,
    startListen, startShadow, replayShadowSentence, nextShadowSentence, stopSpeech,
  };
}

function SampleAnswerSpeech({ text, onAnalytics, onBeforePlay }: SampleSpeechProps) {
  const {
    canSpeak, sentences, mode, shadowIndex,
    startListen, startShadow, replayShadowSentence, nextShadowSentence, stopSpeech,
  } = useSampleSpeech({ text, onAnalytics, onBeforePlay });
  return (
    <div>
      <div className="text-xs font-semibold uppercase tracking-wider mb-1.5" style={{ color: 'var(--av-primary)' }}>
        Bài nói mẫu
      </div>
      {canSpeak ? (
        <div className="result-sample-controls">
          <button
            className={`result-sample-btn${mode === 'listen' ? ' is-active' : ''}`}
            onClick={startListen}
            type="button"
          >
            {mode === 'listen' ? '■ Dừng' : '▶ Nghe bài mẫu'}
          </button>
          {mode !== 'shadow' ? (
            <button
              className="result-sample-btn"
              onClick={startShadow}
              type="button"
            >
              Nhại từng câu
            </button>
          ) : (
            <>
              <span className="result-sample-progress" aria-live="polite">
                Câu {shadowIndex + 1}/{sentences.length}
              </span>
              <button className="result-sample-btn" onClick={replayShadowSentence} type="button">
                Đọc lại câu này
              </button>
              <button className="result-sample-btn is-active" onClick={nextShadowSentence} type="button">
                {shadowIndex + 1 < sentences.length ? 'Câu kế' : 'Xong'}
              </button>
              <button className="result-sample-btn" onClick={stopSpeech} type="button">
                Thoát
              </button>
            </>
          )}
        </div>
      ) : null}
      <div className="improved-block text-sm">
        {mode === 'shadow' ? (
          sentences.map((sentence, index) => (
            <Fragment key={`${index}:${sentence}`}>
              {index > 0 ? ' ' : null}
              <span className={index === shadowIndex ? 'result-sample-sentence--active' : undefined}>
                {sentence}
              </span>
            </Fragment>
          ))
        ) : text}
      </div>
    </div>
  );
}

function QuestionFeedback({
  card,
  practiceMap,
  sessionPart,
  audioUrl,
  activeAudio,
  onPlayWord,
  onSpeakSample,
  onSampleAnalytics,
  onBeforeSpeechPlay,
}: {
  card: any;
  practiceMap: ReadonlyMap<string, string>;
  sessionPart: number | null;
  audioUrl: string;
  activeAudio: string;
  onPlayWord: (key: string, qId: string, url: string, window: WeakWordWindow) => void;
  onSpeakSample: (word: string, locale?: string) => void;
  onSampleAnalytics: (kind: 'listen' | 'shadow', sentences: number) => void;
  onBeforeSpeechPlay?: () => void;
}) {
  const feedback = card.feedback;
  // True exactly when the mock-mode branch below renders the Pronunciation feedback text.
  const mockPronFeedbackShown = !card.gradingFailed
    && !(card.contentPurged && !feedback)
    && !card.isPractice
    && hasDetailedFeedback(feedback)
    && Boolean(feedback.p_feedback);
  return (
    <>
      {card.warnings.length ? (
        <div className="ds-result-warnings">
          {card.warnings.map((warning: any, index: number) => (
            <div className="ds-warning-banner" key={`${warning.message}:${index}`} role="alert">
              <span className="ds-warning-icon" aria-hidden="true">{warning.icon}</span>
              <p className="ds-warning-message">{warning.message}</p>
            </div>
          ))}
        </div>
      ) : null}
      <Transcript segments={card.transcript} />
      <GrammarCheck groups={card.grammarGroups} moreCount={card.grammarMoreCount} />
      {card.gradingFailed ? (
        <div className="text-sm result-acc-failed italic">{card.statusMessage}</div>
      ) : card.contentPurged && !feedback ? (
        <p className="text-sm italic" style={{ color: 'var(--av-text-secondary)' }}>{card.statusMessage}</p>
      ) : card.isPractice ? (
        <>
          <p className="text-xs italic mb-2" style={{ color: 'var(--av-text-secondary)' }}>
            Chế độ luyện tập — phản hồi dạng gợi ý (điểm mạnh, ngữ pháp, từ vựng, phát âm), không chấm theo 4 tiêu chí IELTS.
          </p>
          <BulletSection items={feedback?.strengths} title="Điểm mạnh" tone="var(--av-success)" />
          <GrammarIssues
            issues={feedback?.grammar_issues}
            recommendations={feedback?.grammar_recommendations}
            practiceMap={practiceMap}
          />
          <BulletSection items={feedback?.vocabulary_issues} title="Lỗi từ vựng" tone="var(--av-warning)" />
          <VocabRecommendations recommendations={feedback?.vocab_recommendations} />
          <BulletSection items={feedback?.pronunciation_issues} title="Luyện phát âm — gợi ý chung" tone="var(--av-info)" />
          <Corrections corrections={feedback?.corrections} />
          {feedback?.sample_answer ? (
            <SampleAnswerSpeech
              text={feedback.sample_answer}
              onAnalytics={onSampleAnalytics}
              onBeforePlay={onBeforeSpeechPlay}
            />
          ) : null}
        </>
      ) : hasDetailedFeedback(feedback) ? (
        <>
          <p className="text-xs italic mb-2" style={{ color: 'var(--av-text-secondary)' }}>
            Chế độ thi thử — chấm theo 4 tiêu chí IELTS (Fluency &amp; Coherence, Lexical, Grammar, Phát âm).
          </p>
          {[
            ['fc_feedback', 'Fluency & Coherence'],
            ['lr_feedback', 'Lexical Resource'],
            ['gra_feedback', 'Grammar & Accuracy'],
            ['p_feedback', 'Pronunciation'],
          ].map(([key, label]) => feedback[key] ? (
            <div key={key}>
              <div className="text-xs font-semibold uppercase tracking-wider mb-1" style={{ color: 'var(--av-primary)' }}>{label}</div>
              <div className="text-sm" style={{ color: 'var(--av-text-secondary)', lineHeight: 1.65 }}>{feedback[key]}</div>
            </div>
          ) : null)}
          <BulletSection items={feedback.strengths} title="Điểm mạnh" tone="var(--av-success)" />
          <BulletSection items={feedback.improvements} title="Cần cải thiện" tone="var(--av-warning)" />
          {feedback.improved_response ? (
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider mb-1.5" style={{ color: 'var(--av-primary)' }}>
                Câu trả lời mẫu
              </div>
              <div className="improved-block text-sm">{feedback.improved_response}</div>
            </div>
          ) : null}
        </>
      ) : feedback ? (
        <p className="text-sm italic" style={{ color: 'var(--av-text-secondary)' }}>
          Chưa có nhận xét chi tiết cho câu trả lời này.
        </p>
      ) : null}
      <Pronunciation
        activeAudio={activeAudio}
        audioKeyPrefix={card.key}
        audioUrl={audioUrl}
        onPlayWord={onPlayWord}
        onSpeakSample={onSpeakSample}
        questionId={String(card.questionId || card.response?.question_id || '')}
        questionPart={sessionPart}
        response={card.response}
        notSampledNoteShownElsewhere={mockPronFeedbackShown}
      />
    </>
  );
}

type PlayWord = (
  key: string,
  questionId: string,
  url: string,
  window: WeakWordWindow,
  onStarted?: () => void,
) => void;

/** Open state, D-358 events and the current recording URL of each question, for both trees. */
export function useQuestionCards({ sessionId, refreshedAudioUrls, onPlayWord, initialOpen = [] }: {
  sessionId: string;
  refreshedAudioUrls: Record<string, string>;
  onPlayWord: PlayWord;
  initialOpen?: string[];
}) {
  const [open, setOpen] = useState<Set<string>>(() => new Set(initialOpen));
  // D-358: one `speaking_result_question_expand` per (session, question).
  const expandSent = useRef(new Set<string>());
  return (card: any, questionIndex: number) => {
    const isOpen = open.has(card.key);
    const questionId = String(card.questionId || card.response?.question_id || '');
    const hasOverride = Boolean(questionId && Object.prototype.hasOwnProperty.call(refreshedAudioUrls, questionId));
    return {
      isOpen,
      questionId,
      hasOverride,
      effectiveAudioUrl: hasOverride ? refreshedAudioUrls[questionId] : card.audioUrl,
      // D-358: counted only once the word's segment really starts playing
      // (after a URL refresh too); a failed play or a stop press sends nothing.
      playWord: (key: string, qId: string, url: string, wordWindow: WeakWordWindow) => {
        onPlayWord(key, qId, url, wordWindow, () => {
          trackSpeakingResultEvent('speaking_weak_word_play', sessionId, { question_index: questionIndex });
        });
      },
      toggle: () => {
        const expandKey = `${sessionId}:${questionIndex}`;
        if (!isOpen && !expandSent.current.has(expandKey)) {
          expandSent.current.add(expandKey);
          trackSpeakingResultEvent('speaking_result_question_expand', sessionId, { question_index: questionIndex });
        }
        setOpen((current) => {
          const next = new Set(current);
          if (next.has(card.key)) next.delete(card.key);
          else next.add(card.key);
          return next;
        });
      },
    };
  };
}

function QuestionAccordion({
  sessionId,
  cards,
  activeAudio,
  refreshedAudioUrls,
  sessionPart,
  onAudio,
  onPlayWord,
  onSpeakSample,
  onDownload,
  practiceMap,
  onSampleAnalytics,
  onBeforeSpeechPlay,
}: {
  sessionId: string;
  cards: any[];
  activeAudio: string;
  refreshedAudioUrls: Record<string, string>;
  sessionPart: number | null;
  onAudio: (key: string, questionId: string, url: string) => void;
  onPlayWord: PlayWord;
  onSpeakSample: (word: string, locale?: string) => void;
  onDownload: (url: string, filename: string) => void;
  practiceMap: ReadonlyMap<string, string>;
  onSampleAnalytics: (kind: 'listen' | 'shadow', sentences: number) => void;
  onBeforeSpeechPlay?: () => void;
}) {
  const questionCard = useQuestionCards({ sessionId, refreshedAudioUrls, onPlayWord });
  if (!cards.length) return <p className="av-text-faint text-sm">Không có câu hỏi nào.</p>;
  return cards.map((card, questionIndex) => {
    const { isOpen, questionId, hasOverride, effectiveAudioUrl, playWord, toggle } = questionCard(card, questionIndex);
    return (
      <div className="card overflow-hidden" key={card.key}>
        <button
          aria-expanded={isOpen}
          className="result-acc-btn w-full text-left px-5 py-4 flex items-start justify-between gap-3 transition-colors"
          onClick={toggle}
          type="button"
        >
          <span className="flex-1">
            <span className="text-sm font-semibold result-acc-title mb-1 block">{card.questionText}</span>
            <span className="flex flex-wrap gap-1">
              {card.bandPills.length ? card.bandPills.map((pill: any) => (
                <span className={`text-xs font-semibold ${bandClass(pill.value)} mr-2`} key={pill.key}>
                  {pill.label}: {formatBand(pill.value)}
                </span>
              )) : card.gradingFailed ? (
                <span className="text-xs result-acc-failed">Chấm điểm không thành công</span>
              ) : !card.response ? (
                <span className="text-xs av-text-faint">Chưa có câu trả lời</span>
              ) : (
                <span className="text-xs av-text-faint">Đã ghi nhận câu trả lời</span>
              )}
              {card.isPractice && card.bandPills.length ? (
                <span className="text-xs" style={{ color: 'var(--av-text-muted)' }}>Chế độ luyện tập</span>
              ) : card.contentPurged && !card.feedback ? (
                <span className="text-xs" style={{ color: 'var(--av-text-muted)' }}>Đã xoá nhận xét (hết hạn lưu trữ)</span>
              ) : null}
            </span>
            {card.speechRateText ? (
              <span className="block text-xs mt-1" style={{ color: 'var(--av-text-secondary)' }}>
                {card.speechRateText}
              </span>
            ) : null}
          </span>
          <span className={`acc-chevron shrink-0 mt-0.5 ${isOpen ? 'rotated' : ''}`} aria-hidden="true">⌄</span>
        </button>
        {effectiveAudioUrl ? (
          <div style={{ padding: '8px 20px', borderTop: '1px solid var(--av-border-subtle)', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button className="btn-secondary" onClick={() => onAudio(card.key, questionId, effectiveAudioUrl)} style={{ fontSize: 12, padding: '6px 12px' }} type="button">
              {activeAudio === card.key ? '■ Dừng' : '▶ Nghe lại'}
            </button>
            <button className="btn-secondary" onClick={() => onDownload(effectiveAudioUrl, card.audioFilename)} style={{ fontSize: 12, padding: '6px 12px' }} type="button">
              ↓ Tải audio
            </button>
          </div>
        ) : card.audioLookupFailed ? (
          <p role="status" className="px-5 py-2 text-sm av-text-muted">
            Tạm thời chưa tải được liên kết ghi âm. Hãy tải lại trang để thử lại; kết quả chấm vẫn được giữ nguyên.
          </p>
        ) : hasOverride ? (
          <p role="status" className="px-5 py-2 text-sm av-text-muted">
            {WEAK_WORD_AUDIO_UNAVAILABLE_COPY}
          </p>
        ) : null}
        <div className={`acc-body px-5 pb-5 space-y-3 ${isOpen ? 'open' : ''}`}>
          {card.cueBullets.length || card.cueReflection ? (
            <div className="result-cue-card">
              <p className="result-cue-card__label">You should say:</p>
              {card.cueBullets.length ? <ul>{card.cueBullets.map((bullet: string, index: number) => <li key={`${index}:${bullet}`}>{bullet}</li>)}</ul> : null}
              {card.cueReflection ? <p className="result-cue-card__reflection">{card.cueReflection}</p> : null}
            </div>
          ) : null}
          <QuestionFeedback
            activeAudio={activeAudio}
            audioUrl={effectiveAudioUrl}
            card={card}
            onBeforeSpeechPlay={onBeforeSpeechPlay}
            onPlayWord={playWord}
            onSampleAnalytics={onSampleAnalytics}
            onSpeakSample={onSpeakSample}
            practiceMap={practiceMap}
            sessionPart={sessionPart}
          />
        </div>
      </div>
    );
  });
}

/** D-358: "Bài tiếp" is a link or a button depending on the exit. */
export function trackNextClick(event: MouseEvent, sessionId: string) {
  const target = event.target as Element | null;
  const control = target?.closest?.('a, button');
  if (control && control.closest('[data-exit="next"]') && !control.hasAttribute('disabled')) {
    trackSpeakingResultEvent('speaking_result_next_click', sessionId);
  }
}

type ResultContentProps = {
  view: any;
  sessionId: string;
  requestKey: string;
  vocabBankEnabled: boolean;
  learnerV2Enabled: boolean;
};

/** Playback, downloads, PDF, retry and the "Làm gì tiếp" exits of one result, for both trees. */
export function useResultContent({
  view,
  sessionId,
  requestKey,
  learnerV2Enabled,
}: Omit<ResultContentProps, 'vocabBankEnabled'>) {
  const [toast, setToast] = useState<ToastState>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [retryBusy, setRetryBusy] = useState(false);
  const [openingNext, setOpeningNext] = useState(false);
  const [retryRateLimit, setRetryRateLimit] = useState<SpeakingRateLimitNotice | null>(null);
  const [activeAudio, setActiveAudio] = useState('');
  const [refreshedAudioState, setRefreshedAudioState] = useState<KeyedState<Record<string, string>> | null>(null);
  const refreshedAudioUrls = refreshedAudioState?.key === requestKey ? refreshedAudioState.value : EMPTY_AUDIO_MAP;
  const parsedPart = Number(view.part);
  const sessionPart = Number.isInteger(parsedPart) && parsedPart > 0 ? parsedPart : null;
  const [classAssignmentsState, setClassAssignmentsState] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    rows: any[] | null;
  }>({ status: 'idle', rows: null });
  const [classAssignmentsAttempt, setClassAssignmentsAttempt] = useState(0);
  const [grammarPracticeState, setGrammarPracticeState] = useState<KeyedState<Map<string, string>> | null>(null);
  const grammarPracticeMap = grammarPracticeState?.key === requestKey ? grammarPracticeState.value : EMPTY_PRACTICE_MAP;
  const hasGrammarSlug = useMemo(() => (
    (Array.isArray(view.grammarResources) && view.grammarResources.some((item: any) => item?.category && item?.slug))
    || (Array.isArray(view.cards) && view.cards.some((card: any) =>
      card?.isPractice
      && Array.isArray(card?.feedback?.grammar_recommendations)
      && card.feedback.grammar_recommendations.some((rec: any) => rec?.category && rec?.slug)))
  ), [view]);
  const nextLesson = useTodayNextLesson(!view.isClassTask && learnerV2Enabled);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playbackSeqRef = useRef(0);
  const activeCleanupRef = useRef<(() => void) | null>(null);
  const readyAudioRef = useRef<{ key: string; url: string; audio: HTMLAudioElement } | null>(null);
  const blobUrls = useRef(new Set<string>());
  const actionControllers = useRef(new Set<AbortController>());
  const audioDownloads = useRef(new Set<string>());
  const pdfInFlight = useRef(false);
  const retryInFlight = useRef(false);
  const openingNextInFlight = useRef(false);
  const retryRequestId = useRef('');
  const sampleAnalyticsSent = useRef(new Set<'listen' | 'shadow'>());
  const alive = useRef(true);
  const openTrackedFor = useRef('');

  // D-358: one `speaking_result_open` per session. A sealed mock sitting sends nothing.
  useEffect(() => {
    if (view.isSealed || openTrackedFor.current === sessionId) return;
    openTrackedFor.current = sessionId;
    trackSpeakingResultEvent('speaking_result_open', sessionId, {
      question_count: Array.isArray(view.cards) ? view.cards.length : 0,
      is_revisit: speakingResultIsRevisit(view.completedAt),
    });
  }, [sessionId, view]);

  const reportSampleAnalytics = useCallback((kind: 'listen' | 'shadow', sentences: number) => {
    if (sampleAnalyticsSent.current.has(kind)) return;
    sampleAnalyticsSent.current.add(kind);
    if (typeof window.api?.post !== 'function') return;
    Promise.resolve(window.api.post('/api/analytics/events', {
      event_name: kind === 'listen' ? 'speaking_sample_listen' : 'speaking_sample_shadow',
      event_data: { sentences },
    })).catch(() => {});
  }, []);

  const showToast = useCallback((message: string) => {
    setToast({ id: Date.now(), message });
  }, []);

  const reloadClassAssignments = useCallback(() => {
    setClassAssignmentsAttempt((attempt) => attempt + 1);
  }, []);

  useEffect(() => {
    if (!view.isClassTask) {
      setClassAssignmentsState({ status: 'idle', rows: null });
      return undefined;
    }
    const abort = new AbortController();
    setClassAssignmentsState((prev) => ({ status: 'loading', rows: prev.rows }));
    (async () => {
      try {
        const raw = await getBrowserJson('/api/class/me', undefined, abort.signal);
        const parsed = normalizeMyClassResponse(raw);
        if (abort.signal.aborted) return;
        if (!parsed) {
          setClassAssignmentsState({ status: 'error', rows: null });
          return;
        }
        if (!parsed.hasClass) {
          setClassAssignmentsState({ status: 'ready', rows: [] });
          return;
        }
        if (
          parsed.warnings?.includes('assignments')
          || parsed.warnings?.includes('assignments_contract')
          || !Array.isArray(parsed.assignments)
        ) {
          setClassAssignmentsState({ status: 'error', rows: null });
          return;
        }
        setClassAssignmentsState({
          status: 'ready',
          rows: parsed.assignments.filter((row: any) => row && row.itemId !== view.classTaskItemId),
        });
      } catch {
        if (!abort.signal.aborted) setClassAssignmentsState({ status: 'error', rows: null });
      }
    })();
    return () => abort.abort();
  }, [view.isClassTask, view.classTaskItemId, classAssignmentsAttempt]);

  useEffect(() => {
    if (!hasGrammarSlug) {
      setGrammarPracticeState(null);
      return undefined;
    }
    const abort = new AbortController();
    let disposed = false;
    (async () => {
      try {
        const payload = await getBrowserJson('/api/grammar/exercises', undefined, abort.signal);
        if (disposed || abort.signal.aborted) return;
        setGrammarPracticeState({ key: requestKey, value: grammarPracticeIndex(payload) });
      } catch {
        if (!disposed && !abort.signal.aborted) {
          setGrammarPracticeState({ key: requestKey, value: new Map() });
        }
      }
    })();
    return () => {
      disposed = true;
      abort.abort();
    };
  }, [hasGrammarSlug, requestKey]);

  const openNextAssignment = useCallback(async (row: any) => {
    if (openingNextInFlight.current) return;
    openingNextInFlight.current = true;
    setOpeningNext(true);
    try {
      await openClassAssignment(row, {
        router: { push: (href: string) => { window.location.assign(href); } },
        isCurrent: () => alive.current,
      });
    } catch (caught) {
      if (!alive.current) return;
      showToast(`Không mở được bài tiếp theo: ${messageOf(caught)}`);
    } finally {
      openingNextInFlight.current = false;
      if (alive.current) setOpeningNext(false);
    }
  }, [showToast]);

  const stopSpeechSample = useCallback(() => {
    if (activeSampleSpeechOwner !== null) {
      claimSampleSpeechOwner(null);
    }
    if (typeof window !== 'undefined' && typeof window.speechSynthesis?.cancel === 'function') {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {
        /* speechSynthesis unavailable */
      }
    }
  }, []);

  const clearReadyAudio = useCallback(() => {
    const ready = readyAudioRef.current;
    readyAudioRef.current = null;
    if (ready && ready.audio !== audioRef.current) {
      ready.audio.onended = null;
      ready.audio.onerror = null;
      ready.audio.ontimeupdate = null;
      ready.audio.pause();
      ready.audio.src = '';
    }
  }, []);

  const stopActiveAudio = useCallback(() => {
    playbackSeqRef.current += 1;
    const current = audioRef.current;
    const cleanup = activeCleanupRef.current;
    cleanup?.();
    if (current) {
      current.onended = null;
      current.onerror = null;
      current.ontimeupdate = null;
      current.pause();
      current.src = '';
      if (audioRef.current === current) {
        audioRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (activeSampleSpeechOwner !== null) {
        stopSpeechSample();
      }
      stopActiveAudio();
      clearReadyAudio();
      actionControllers.current.forEach((controller) => controller.abort());
      actionControllers.current.clear();
      blobUrls.current.forEach((url) => URL.revokeObjectURL(url));
      blobUrls.current.clear();
    };
  }, [clearReadyAudio, stopActiveAudio, stopSpeechSample]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast((current) => current?.id === toast.id ? null : current), 5000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const pauseActiveAudio = useCallback(() => {
    stopActiveAudio();
    setActiveAudio('');
  }, [stopActiveAudio]);

  const playAudio = useCallback((
    key: string,
    questionId: string,
    initialUrl: string,
    segment?: WeakWordWindow | null,
    onStarted?: () => void,
  ) => {
    stopSpeechSample();
    if (audioRef.current || activeAudio === key) {
      const wasSame = activeAudio === key;
      stopActiveAudio();
      setActiveAudio('');
      if (wasSame) return;
    }

    const attemptId = ++playbackSeqRef.current;
    let startReported = false;

    const startAttempt = (url: string, allowResign: boolean) => {
      if (!alive.current || playbackSeqRef.current !== attemptId) return;
      const reusable = readyAudioRef.current;
      let audio: HTMLAudioElement;
      if (reusable && reusable.key === key && reusable.url === url && reusable.audio.readyState >= 1) {
        readyAudioRef.current = null;
        audio = reusable.audio;
      } else {
        clearReadyAudio();
        audio = new Audio(url);
      }
      audioRef.current = audio;
      setActiveAudio(key);

      let failed = false;
      let cleaned = false;
      let playStarted = false;
      let localTimer: number | null = null;
      let metadataHandler: (() => void) | null = null;
      let seekedHandler: (() => void) | null = null;

      const isActiveAttempt = () => (
        !cleaned && !failed && audioRef.current === audio && playbackSeqRef.current === attemptId
      );

      const clearLocalTimer = () => {
        if (localTimer !== null) {
          window.clearTimeout(localTimer);
          localTimer = null;
        }
      };

      const removeSeekListeners = () => {
        if (typeof audio.removeEventListener === 'function') {
          if (metadataHandler) audio.removeEventListener('loadedmetadata', metadataHandler);
          if (seekedHandler) audio.removeEventListener('seeked', seekedHandler);
        }
        metadataHandler = null;
        seekedHandler = null;
      };

      const cleanupHandlers = () => {
        if (cleaned) return;
        cleaned = true;
        clearLocalTimer();
        removeSeekListeners();
        audio.onended = null;
        audio.onerror = null;
        audio.ontimeupdate = null;
        if (audioRef.current === audio) {
          audioRef.current = null;
        }
        if (activeCleanupRef.current === cleanupHandlers) {
          activeCleanupRef.current = null;
        }
      };
      activeCleanupRef.current = cleanupHandlers;

      const stopAtSegmentEnd = () => {
        if (!isActiveAttempt()) return;
        audio.pause();
        cleanupHandlers();
        if (alive.current) setActiveAudio('');
      };

      const abortSeekUnavailable = () => {
        if (!isActiveAttempt()) return;
        failed = true;
        audio.pause();
        audio.src = '';
        cleanupHandlers();
        if (alive.current) {
          setActiveAudio('');
          showToast('Không thể phát đúng đoạn từ này từ bản ghi.');
        }
      };

      const handleFailure = (caught?: unknown) => {
        if (failed) return;
        failed = true;
        const isNotAllowed = Boolean(
          caught && typeof caught === 'object' && (caught as { name?: unknown }).name === 'NotAllowedError',
        );
        if (isNotAllowed) {
          audio.pause();
          cleanupHandlers();
          if (!alive.current || playbackSeqRef.current !== attemptId) {
            audio.src = '';
            return;
          }
          clearReadyAudio();
          readyAudioRef.current = { key, url, audio };
          setActiveAudio('');
          showToast('Trình duyệt chặn tự phát — hãy bấm lại để nghe đoạn này.');
          return;
        }
        audio.pause();
        audio.src = '';
        cleanupHandlers();
        if (!alive.current || playbackSeqRef.current !== attemptId) return;
        if (!allowResign || !sessionId || !questionId) {
          setActiveAudio('');
          showToast('Không phát được audio. Hãy thử tải file về máy.');
          return;
        }
        const controller = new AbortController();
        actionControllers.current.add(controller);
        void (async () => {
          try {
            const items = await getSessionAudioUrls(sessionId, controller.signal);
            if (!alive.current || controller.signal.aborted || playbackSeqRef.current !== attemptId) return;
            const refreshedUrl = resolveRefreshedQuestionAudioUrl(items, questionId);
            setRefreshedAudioState((prev) => {
              const current = prev?.key === requestKey ? prev.value : {};
              return {
                key: requestKey,
                value: { ...current, [questionId]: refreshedUrl },
              };
            });
            if (!refreshedUrl) {
              setActiveAudio('');
              showToast(WEAK_WORD_AUDIO_UNAVAILABLE_COPY);
              return;
            }
            startAttempt(refreshedUrl, false);
          } catch (refreshError) {
            if (isAbort(refreshError) || controller.signal.aborted) return;
            if (!alive.current || playbackSeqRef.current !== attemptId) return;
            setActiveAudio('');
            showToast('Không phát được audio. Hãy thử tải file về máy.');
          } finally {
            actionControllers.current.delete(controller);
          }
        })();
      };

      const beginAudiblePlay = () => {
        if (!isActiveAttempt() || playStarted) return;
        playStarted = true;
        if (segment) {
          audio.ontimeupdate = () => {
            if (!isActiveAttempt()) return;
            const now = Number(audio.currentTime || 0);
            if (now >= segment.stopSeconds) {
              stopAtSegmentEnd();
              return;
            }
            const remaining = segment.stopSeconds - now;
            if (now >= segment.startSeconds && remaining > 0 && remaining <= 0.25 && localTimer === null) {
              localTimer = window.setTimeout(() => {
                localTimer = null;
                if (!isActiveAttempt()) return;
                if (Number(audio.currentTime || 0) >= segment.stopSeconds) {
                  stopAtSegmentEnd();
                }
              }, Math.ceil(remaining * 1000));
            }
          };
        }
        audio.muted = false;
        const reportStarted = () => {
          if (startReported || !isActiveAttempt()) return;
          startReported = true;
          onStarted?.();
        };
        try {
          const playResult = audio.play();
          if (playResult && typeof playResult.then === 'function') {
            playResult.then(reportStarted, (err) => handleFailure(err));
          } else {
            reportStarted();
          }
        } catch (err) {
          handleFailure(err);
        }
      };

      audio.onended = () => {
        if (!isActiveAttempt()) return;
        cleanupHandlers();
        if (alive.current) setActiveAudio('');
      };
      audio.onerror = () => handleFailure();

      if (segment && segment.startSeconds > 0 && Number.isFinite(segment.startSeconds)) {
        const hasOutOfRangeDuration = () => (
          Number.isFinite(audio.duration) && audio.duration < segment.startSeconds
        );
        const isSettledWithinWindow = (settled: number, target: WeakWordWindow) => (
          Number.isFinite(settled)
          && settled > 0
          && Math.abs(settled - target.startSeconds) <= 0.1
          && settled < target.stopSeconds
        );
        const verifySettledAndPlay = () => {
          if (!isActiveAttempt()) return;
          if (hasOutOfRangeDuration() || !isSettledWithinWindow(Number(audio.currentTime), segment)) {
            abortSeekUnavailable();
            return;
          }
          beginAudiblePlay();
        };
        const seekAfterMetadata = () => {
          if (!isActiveAttempt()) return;
          if (hasOutOfRangeDuration()) {
            abortSeekUnavailable();
            return;
          }
          if (!audio.seeking && isSettledWithinWindow(Number(audio.currentTime), segment)) {
            beginAudiblePlay();
            return;
          }
          let seekThrew = false;
          try {
            audio.currentTime = segment.startSeconds;
          } catch (_) {
            seekThrew = true;
          }
          if (seekThrew) {
            abortSeekUnavailable();
            return;
          }
          if (audio.seeking && typeof audio.addEventListener === 'function') {
            seekedHandler = () => {
              seekedHandler = null;
              verifySettledAndPlay();
            };
            audio.addEventListener('seeked', seekedHandler, { once: true });
            return;
          }
          verifySettledAndPlay();
        };

        audio.muted = true;
        if (audio.readyState >= 1) {
          seekAfterMetadata();
        } else if (typeof audio.addEventListener === 'function') {
          metadataHandler = () => {
            metadataHandler = null;
            seekAfterMetadata();
          };
          audio.addEventListener('loadedmetadata', metadataHandler, { once: true });
          if (typeof audio.load === 'function') {
            try {
              audio.load();
            } catch (_) {
              /* load() optional in synthetic mocks */
            }
          }
        } else {
          seekAfterMetadata();
        }
        return;
      }

      beginAudiblePlay();
    };

    startAttempt(initialUrl, true);
  }, [activeAudio, clearReadyAudio, requestKey, sessionId, showToast, stopActiveAudio, stopSpeechSample]);

  const speakSample = useCallback((wordText: string, locale?: string) => {
    const trimmed = wordText.trim();
    if (!trimmed) return;
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
    if (!synth || typeof synth.speak !== 'function' || typeof SpeechSynthesisUtterance !== 'function') {
      showToast('Trình duyệt không hỗ trợ phát âm mẫu.');
      return;
    }
    const localVoice = pickLocalSpeechVoice(readSpeechSynthesisVoices(synth), locale);
    if (!localVoice) {
      return;
    }
    stopActiveAudio();
    setActiveAudio('');
    claimSampleSpeechOwner(WEAK_WORD_SPEECH_OWNER);
    try {
      synth.cancel?.();
      const utterance = new SpeechSynthesisUtterance(trimmed);
      utterance.voice = localVoice;
      utterance.lang = localVoice.lang;
      utterance.onend = () => {
        releaseSampleSpeechOwner(WEAK_WORD_SPEECH_OWNER);
      };
      utterance.onerror = (event) => {
        releaseSampleSpeechOwner(WEAK_WORD_SPEECH_OWNER);
        const err = (event as SpeechSynthesisErrorEvent | undefined)?.error;
        if (err === 'canceled' || err === 'interrupted') return;
        if (alive.current) showToast('Không phát được âm mẫu trên trình duyệt này.');
      };
      synth.speak(utterance);
    } catch (_) {
      releaseSampleSpeechOwner(WEAK_WORD_SPEECH_OWNER);
      showToast('Không phát được âm mẫu trên trình duyệt này.');
    }
  }, [showToast, stopActiveAudio]);

  const downloadAudio = async (url: string, filename: string) => {
    if (audioDownloads.current.has(url)) return;
    audioDownloads.current.add(url);
    const controller = new AbortController();
    actionControllers.current.add(controller);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (!alive.current || controller.signal.aborted) return;
      const blobUrl = URL.createObjectURL(blob);
      blobUrls.current.add(blobUrl);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = filename;
      anchor.click();
      window.setTimeout(() => {
        URL.revokeObjectURL(blobUrl);
        blobUrls.current.delete(blobUrl);
      }, 2000);
    } catch (caught) {
      if (isAbort(caught) || controller.signal.aborted) return;
      console.warn('[result] audio download failed:', caught);
      showToast('Không tải được audio. Bạn vẫn có thể dùng nút Nghe lại.');
    } finally {
      audioDownloads.current.delete(url);
      actionControllers.current.delete(controller);
    }
  };

  const downloadPdf = async () => {
    if (pdfInFlight.current) return;
    pdfInFlight.current = true;
    setPdfBusy(true);
    const controller = new AbortController();
    actionControllers.current.add(controller);
    try {
      const sb = (window as any).getSupabase?.();
      if (!sb?.auth) throw new Error('missing-supabase-client');
      const { data } = await sb.auth.getSession();
      const token = data?.session?.access_token;
      if (!token) throw new Error('missing-session');
      const response = await fetch(`${window.api.base || ''}/sessions/${encodeURIComponent(view.sessionId)}/export/pdf`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (!alive.current || controller.signal.aborted) return;
      const blobUrl = URL.createObjectURL(blob);
      blobUrls.current.add(blobUrl);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = 'IELTS_Report.pdf';
      anchor.click();
      window.setTimeout(() => {
        URL.revokeObjectURL(blobUrl);
        blobUrls.current.delete(blobUrl);
      }, 2000);
    } catch (caught) {
      if (isAbort(caught) || controller.signal.aborted) return;
      console.error('[result] PDF export failed:', caught);
      showToast('Không thể tạo PDF lúc này. Vui lòng thử lại sau.');
    } finally {
      pdfInFlight.current = false;
      actionControllers.current.delete(controller);
      if (alive.current) setPdfBusy(false);
    }
  };

  const retry = async () => {
    if (retryInFlight.current) return;
    if (view.mode === 'test_full') return;
    const part = Number(view.part);
    if (![1, 2, 3].includes(part)) {
      showToast('Phiên cũ thiếu thông tin Part hợp lệ nên chưa thể tạo lại.');
      return;
    }
    retryInFlight.current = true;
    setRetryBusy(true);
    setRetryRateLimit(null);
    setToast(null);
    const storageKey = `aver:result-retry:${requestKey}`;
    if (!retryRequestId.current) {
      try {
        const saved = sessionStorage.getItem(storageKey) || '';
        retryRequestId.current = validUuid(saved) ? saved : mintUuid();
        sessionStorage.setItem(storageKey, retryRequestId.current);
      } catch (_) {
        retryRequestId.current = mintUuid();
      }
    }
    try {
      const data = await window.api.post<{ session_id?: string; id?: string }>('/sessions', {
        mode: view.mode || 'practice',
        part,
        topic: view.topic,
        client_session_id: retryRequestId.current,
      });
      const nextId = data?.session_id || data?.id;
      if (!nextId) throw new Error('missing-session-id');
      if (alive.current) {
        try { sessionStorage.removeItem(storageKey); } catch (_) { /* storage unavailable */ }
        // The centralized policy preserves Legacy admission until Gate E passes,
        // while keeping this caller safe when the policy later moves to Next.
        window.location.href = admitCorePlayer('speaking', { session_id: nextId });
      }
    } catch (caught) {
      console.error('[result] retry session failed:', caught);
      if (alive.current) {
        retryInFlight.current = false;
        setRetryBusy(false);
        const rateLimit = speakingRateLimitNotice(caught);
        if (rateLimit) {
          // Keep retryRequestId + sessionStorage intact on 429 so a lost-response
          // first attempt followed by 429 resolves the same client_session_id once
          // quota recovers instead of opening a duplicate session.
          setRetryRateLimit(rateLimit);
          return;
        }
        showToast('Chưa xác nhận được phiên mới. Bấm lại sẽ kiểm tra cùng một yêu cầu, không tạo trùng.');
      }
    }
  };

  const classAssignments = view.isClassTask ? classAssignmentsState.rows : null;
  const assignmentHref = (row: { itemId?: string }) => (
    row?.itemId ? `/course/assigned?item=${encodeURIComponent(row.itemId)}` : null
  );
  const baseExits = (resultExits({
    skill: 'speaking',
    hasAnnotations: false,
    retryHref: null,
    assignments: classAssignments,
    assignmentHref: view.isClassTask ? assignmentHref : undefined,
    nextLesson: view.isClassTask ? null : nextLesson,
    returnHref: view.returnHref,
    hideHub: view.isClassTask,
  }) as Array<ResultExit & { source?: string }>).map((exit) => {
    if (exit.source !== 'assignment' || !Array.isArray(classAssignments)) return exit;
    const row = classAssignments.find((item: any) => assignmentHref(item) === exit.href);
    if (!row) return exit;
    return {
      key: exit.key,
      label: exit.label,
      detail: exit.detail,
      onClick: () => void openNextAssignment(row),
      disabled: openingNext,
      loading: openingNext,
      loadingLabel: 'Đang mở…',
    } satisfies ResultExit;
  });
  const exits: ResultExit[] = view.mode === 'test_full'
    ? baseExits
    : [
        {
          key: 'retry',
          label: 'Luyện lại chủ đề này',
          onClick: retry,
          disabled: retryBusy,
          loading: retryBusy,
          loadingLabel: 'Đang tạo phiên…',
        },
        ...baseExits,
      ];

  return {
    toast, showToast, pdfBusy, downloadPdf, retryRateLimit, activeAudio, refreshedAudioUrls, sessionPart,
    grammarPracticeMap, playAudio, pauseActiveAudio, speakSample, downloadAudio, reportSampleAnalytics,
    exits,
    nextAssignmentFailed: Boolean(view.isClassTask && classAssignmentsState.status === 'error'),
    reloadClassAssignments,
  };
}

function ResultContent({ view, sessionId, requestKey, vocabBankEnabled, learnerV2Enabled }: ResultContentProps) {
  const {
    toast, showToast, pdfBusy, downloadPdf, retryRateLimit, activeAudio, refreshedAudioUrls, sessionPart,
    grammarPracticeMap, playAudio, pauseActiveAudio, speakSample, downloadAudio, reportSampleAnalytics,
    exits, nextAssignmentFailed, reloadClassAssignments,
  } = useResultContent({ view, sessionId, requestKey, learnerV2Enabled });

  if (view.isSealed) return <SealedState />;
  return (
    <main className="av-w-read py-8 space-y-6">
      <section className="card p-5">
        <div className="flex flex-wrap items-center gap-3 mb-1">
          <span className="result-meta-part text-xs font-bold uppercase tracking-wider px-2.5 py-1 rounded-full">
            Part {view.part}
          </span>
          <span className="result-meta-topic text-lg font-semibold">{topicLabel(view.topic)}</span>
        </div>
        <p className="result-meta-date text-sm">{formatDate(view.startedAt)}</p>
      </section>

      {!view.isCompleted ? (
        <div className="ds-warning-banner" role="status">
          <span className="ds-warning-icon" aria-hidden="true">⏳</span>
          <p className="ds-warning-message">
            {view.settling ? SETTLING_COPY : NOT_COMPLETED_COPY}
            {!view.settling && view.finishHref ? <>{' '}<a className="underline font-medium" href={view.finishHref}>{FINISH_SESSION_LABEL}</a></> : null}
          </p>
        </div>
      ) : null}

      <section>
        <div className="ds-band-hero mb-4 ds-fadein">
          <div className="ds-section-head" style={{ marginBottom: 8 }}>Band tổng quan</div>
          <BandValue className="ds-band-value" value={view.overall} />
          {formatBand(view.overall) !== '—' ? (
            <p className="text-xs mt-2" style={{ color: 'var(--av-text-secondary)' }}>
              Band ước tính: do AI chấm, không phải điểm thi IELTS chính thức.
            </p>
          ) : null}
        </div>
        {view.previousSameTopic ? (
          <section
            aria-label="So với lần trước cùng chủ đề"
            className="card p-4 mb-4 space-y-2"
          >
            <h2 className="text-sm font-semibold" style={{ color: 'var(--av-text-primary)' }}>
              So với lần trước cùng chủ đề
              {view.previousSameTopic.dateLabel ? ` (${view.previousSameTopic.dateLabel})` : ''}
            </h2>
            <p className="text-sm" style={{ color: 'var(--av-text-primary)' }}>
              Band tổng {view.previousSameTopic.overall.prevText} →{' '}
              <strong>
                {view.previousSameTopic.overall.currText} {view.previousSameTopic.overall.arrow}
              </strong>
            </p>
            {view.previousSameTopic.criteria.length > 0 ? (
              <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs" style={{ color: 'var(--av-text-secondary)' }}>
                {view.previousSameTopic.criteria.map((item: {
                  key: string;
                  label: string;
                  prevText: string;
                  currText: string;
                  arrow: string;
                }) => (
                  <li key={item.key}>
                    {item.label} {item.prevText} → {item.currText} {item.arrow}
                  </li>
                ))}
              </ul>
            ) : null}
            <div>
              <Link
                className="text-xs font-medium underline"
                href={view.previousSameTopic.href}
                style={{ color: 'var(--av-primary)' }}
              >
                Xem phiếu lần trước ›
              </Link>
            </div>
          </section>
        ) : null}
        {view.partialGrading ? (
          <div className="ds-warning-banner mb-4" role="status">
            <span className="ds-warning-icon" aria-hidden="true">ℹ️</span>
            <p className="ds-warning-message">{view.partialGrading.notice}</p>
          </div>
        ) : null}
        {view.reliabilityNote ? (
          <div className="ds-warning-banner mb-4" role="status">
            <span className="ds-warning-icon" aria-hidden="true">🎙️</span>
            <p className="ds-warning-message">{view.reliabilityNote.message}</p>
          </div>
        ) : null}
        {!view.isPractice ? (
          <div className="grid grid-cols-2 gap-3">
            {[
              ['fc', 'Fluency & Coherence', 'ds-crit-fc'],
              ['lr', 'Lexical Resource', 'ds-crit-lr'],
              ['gra', 'Grammatical Range', 'ds-crit-gra'],
              ['p', 'Pronunciation', 'ds-crit-p'],
            ].map(([key, label, tone]) => (
              <div className={`ds-crit ${tone}`} key={key}>
                <BandValue className="ds-crit-score" value={view.bands[key]} />
                <div className="ds-crit-label">{label}</div>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      <TopFixes items={view.topFixes} />

      <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="card p-5">
          <h2 className="result-card-eyebrow result-card-eyebrow--strength text-xs font-bold uppercase tracking-wider mb-3">Điểm mạnh</h2>
          <ul className="result-feedback-list space-y-2 text-sm"><FeedbackList items={view.strengths} tone="success" /></ul>
        </div>
        <div className="card p-5">
          <h2 className="result-card-eyebrow result-card-eyebrow--improve text-xs font-bold uppercase tracking-wider mb-3">Cần cải thiện</h2>
          <ul className="result-feedback-list space-y-2 text-sm"><FeedbackList items={view.improvements} tone="warning" /></ul>
        </div>
      </section>

      {view.takeaway ? (
        <section className="card p-5">
          <h2 className="result-card-eyebrow result-card-eyebrow--brand text-xs font-bold uppercase tracking-wider mb-2">Trọng tâm luyện tập</h2>
          <p className="text-sm" style={{ color: 'var(--av-text-secondary)' }}>{view.takeaway}</p>
        </section>
      ) : null}

      <GrammarResources resources={view.grammarResources} practiceMap={grammarPracticeMap} />
      <KpWeakWidget requestKey={requestKey} />

      <section>
        <h2 className="result-section-eyebrow text-xs font-bold uppercase tracking-wider mb-3">Chi tiết từng câu hỏi</h2>
        <div className="space-y-3">
          <QuestionAccordion
            sessionId={sessionId}
            activeAudio={activeAudio}
            cards={view.cards}
            onAudio={playAudio}
            onBeforeSpeechPlay={pauseActiveAudio}
            onDownload={downloadAudio}
            onPlayWord={playAudio}
            onSampleAnalytics={reportSampleAnalytics}
            onSpeakSample={speakSample}
            practiceMap={grammarPracticeMap}
            refreshedAudioUrls={refreshedAudioUrls}
            sessionPart={sessionPart}
          />
        </div>
      </section>

      {vocabBankEnabled ? <PendingVocabPanel onToast={showToast} requestKey={requestKey} /> : null}

      <div className="flex flex-wrap gap-3 justify-center pb-8">
        <button className="btn-primary result-icon-btn" disabled={pdfBusy} onClick={downloadPdf} type="button">
          ↓ {pdfBusy ? 'Đang tạo PDF…' : 'Tải báo cáo PDF'}
        </button>
        <Link href={view.returnHref} className="btn-secondary result-icon-btn">▦ {view.returnLabel}</Link>
        {view.mode === 'test_full' && !view.isMockSitting ? (
          <Link href="/speaking?tab=fulltest" className="btn-secondary result-icon-btn">↻ Làm lại Thi thử Speaking 3 Part (AI chấm)</Link>
        ) : null}
      </div>

      {(() => {
        const retryAlert = retryRateLimit ? (
          <Notice
            kind="warning"
            title={retryRateLimit.message}
            action={(
              <>
                {retryRateLimit.links.map((link, index) => (
                  <Fragment key={link.href}>
                    {index > 0 ? ' · ' : null}
                    <Link href={link.href}>{link.label}</Link>
                  </Fragment>
                ))}
              </>
            )}
          />
        ) : null;

        const classAssignmentsErrorNotice = nextAssignmentFailed ? (
          <Notice
            kind="warning"
            title="Không tải được danh sách bài tập tiếp theo của lớp."
            action={(
              <button
                type="button"
                className="underline font-medium"
                onClick={reloadClassAssignments}
              >
                Thử lại
              </button>
            )}
          />
        ) : null;

        if (exits.length === 0) {
          return retryAlert || classAssignmentsErrorNotice ? (
            <div className={`av2-root ${styles.embed} pb-8 space-y-3`}>
              {retryAlert}
              {classAssignmentsErrorNotice}
            </div>
          ) : null;
        }

        return (
          <div
            className={`av2-root ${styles.embed} ${styles.embedNext} pb-8 space-y-4`}
            onClickCapture={(event) => trackNextClick(event, sessionId)}
          >
            <ResultNextSteps exits={exits} retryExtra={retryAlert} />
            {classAssignmentsErrorNotice}
          </div>
        );
      })()}

      {toast ? (
        <div className="result-toast" role="alert" style={{
          position: 'fixed',
          left: '50%',
          bottom: 24,
          transform: 'translateX(-50%)',
          background: 'var(--av-surface-elevated)',
          color: 'var(--av-text-primary)',
          padding: '12px 18px',
          borderRadius: 8,
          boxShadow: 'var(--av-shadow-lg)',
          zIndex: 9999,
          maxWidth: '90vw',
        }}>
          {toast.message}
        </div>
      ) : null}
    </main>
  );
}

export const SETTLING_COPY = 'Đang tổng hợp kết quả…';
export const NOT_COMPLETED_COPY = 'Phiên này chưa hoàn tất trên máy chủ. Điểm tổng hợp chỉ hiện khi phiên đã hoàn tất.';
export const FINISH_SESSION_LABEL = 'Hoàn tất bài nói';
/** Pauses before each quiet re-read of a session whose completion may still be on its way (mục 1030). */
const SETTLE_DELAYS_MS = [2000, 4000, 8000];

/** Resolves after `ms`, and not while the tab is hidden. Never resolves once aborted. */
function visiblePause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const shown = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', shown);
      resolve();
    };
    const timer = window.setTimeout(() => {
      document.addEventListener('visibilitychange', shown, { signal });
      shown();
    }, ms);
    signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
  });
}

/** Session, the saved result and the profile flags, for both trees. */
export function useSessionResult() {
  const { status, user } = useAuth();
  const vocabBankEnabled = useSyncExternalStore(
    subscribeAuthMeProfile,
    () => status === 'signed-in' && getAuthMeProfile(user?.id || null)?.vocab_bank_enabled === true,
    () => false,
  );
  const learnerV2Enabled = useSyncExternalStore(
    subscribeAuthMeProfile,
    () => status === 'signed-in' && getAuthMeProfile(user?.id || null)?.learner_v2_enabled === true,
    () => false,
  );
  const searchParams = useSearchParams();
  const sessionId = searchParams?.get('id')?.trim()
    || searchParams?.get('session_id')?.trim()
    || '';
  const requestKey = status === 'signed-in' && user?.id
    ? `${user.id}:${sessionId}`
    : null;
  const [resultState, setResultState] = useState<KeyedState<any> | null>(null);
  const [errorState, setErrorState] = useState<KeyedState<string> | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const result = resultState?.key === requestKey ? resultState.value : null;
  const error = errorState?.key === requestKey ? errorState.value : null;

  useEffect(() => {
    if (status === 'signed-out') {
      setResultState(null);
      setErrorState(null);
      window.location.replace('/login');
    }
  }, [status]);

  useEffect(() => {
    if (!requestKey) return;
    const controller = new AbortController();
    let disposed = false;
    setResultState(null);
    setErrorState(null);

    if (!sessionId) {
      // G02-T11: a link without its session goes back to Speaking with a notice.
      leaveForParent('/speaking');
      return () => controller.abort();
    }

    (async () => {
      const ready = await whenGlobalReady(
        () => Boolean((window as any).api?.getWith && (window as any).getSupabase),
        'window.api + Supabase (session result)',
      );
      if (!ready || disposed) {
        if (!disposed) setErrorState({
          key: requestKey,
          value: 'Không tải được thành phần kết nối. Hãy tải lại trang.',
        });
        return;
      }

      try {
        const [session, categories] = await Promise.all([
          getSessionDetail(sessionId, controller.signal),
          fetch(`${window.api.base || ''}/api/grammar/categories`, { signal: controller.signal })
            .then((response) => response.ok ? response.json() : null)
            .catch((caught) => {
              if (isAbort(caught)) throw caught;
              return null;
            }),
        ]);
        if (disposed) return;
        if (session?.question_lookup_failed === true) {
          setErrorState({
            key: requestKey,
            value: 'Máy chủ không đọc được câu hỏi đã lưu. Trang không hiển thị dữ liệu rỗng để tránh báo sai kết quả; hãy thử tải lại.',
          });
          return;
        }
        if (session?.response_lookup_failed === true) {
          setErrorState({
            key: requestKey,
            value: 'Máy chủ không đọc được phản hồi đã lưu. Trang không hiển thị dữ liệu rỗng để tránh báo sai kết quả; hãy thử tải lại.',
          });
          return;
        }

        const readAudio = async (): Promise<any[]> => {
          try {
            return await getSessionAudioUrls(sessionId, controller.signal);
          } catch (caught) {
            if (isAbort(caught)) throw caught;
            console.warn('[result] audio lookup unavailable; using authenticated session playback links');
            return [];
          }
        };
        const audioItems = await readAudio();
        if (disposed) return;

        const sb = (window as any).getSupabase();
        const { data } = await sb.auth.getSession();
        if (disposed) return;
        if (!data?.session || data.session.user?.id !== user?.id) {
          setErrorState({ key: requestKey, value: 'Phiên đăng nhập đã thay đổi. Hãy tải lại trang.' });
          return;
        }
        const settling = awaitsCompletion(session);
        const saved = buildSessionResult(session, categories, audioItems);
        setResultState({ key: requestKey, value: { ...saved, settling } });
        if (!settling) return;

        // The page keeps what it shows until a completed session has arrived.
        for (const pause of SETTLE_DELAYS_MS) {
          await visiblePause(pause, controller.signal);
          if (disposed) return;
          let latest: any = null;
          try {
            // A read that never answers must not hold the page on "Đang tổng hợp kết quả…".
            latest = await withDeadline(getSessionDetail(sessionId, controller.signal));
          } catch (caught) {
            if (isAbort(caught)) throw caught;
            console.warn('[result] quiet re-read failed; keeping the shown result', caught);
          }
          if (disposed) return;
          if (latest?.status !== 'completed' || latest.question_lookup_failed === true || latest.response_lookup_failed === true) continue;
          const latestAudio = await withDeadline(readAudio()).catch((caught) => {
            if (isAbort(caught)) throw caught;
            return [] as any[];
          });
          if (!disposed) setResultState({ key: requestKey, value: buildSessionResult(latest, categories, latestAudio) });
          return;
        }
        setResultState({ key: requestKey, value: { ...saved, settling: false } });
      } catch (caught) {
        if (isAbort(caught) || disposed) return;
        console.error('[result] native load failed:', caught);
        const message = statusOf(caught) === 404
          ? 'Không tìm thấy phiên luyện tập hoặc bạn không có quyền truy cập.'
          : 'Không tải được kết quả. Hãy thử lại sau.';
        setErrorState({ key: requestKey, value: message });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [requestKey, sessionId, user?.id, reloadVersion]);

  const loading = status === 'initial-loading'
    || (status === 'signed-in' && Boolean(requestKey) && !result && !error);

  return {
    requestKey, sessionId, result, error, loading, vocabBankEnabled, learnerV2Enabled,
    reload: () => setReloadVersion((value) => value + 1),
  };
}

export function SessionResultBehavior() {
  const { requestKey, sessionId, result, error, loading, vocabBankEnabled, learnerV2Enabled } = useSessionResult();

  return (
    <>
      <ResultHeader
        returnHref={result?.returnHref}
        returnLabel={result?.returnLabel}
        contextLabel={result?.contextLabel}
      />
      {loading ? <LoadingFrame>Đang tải kết quả…</LoadingFrame> : null}
      {error ? <ErrorState message={error} /> : null}
      {result ? <ResultContent key={requestKey || ''} requestKey={requestKey || ''} sessionId={sessionId} view={result} vocabBankEnabled={vocabBankEnabled} learnerV2Enabled={learnerV2Enabled} /> : null}
    </>
  );
}
