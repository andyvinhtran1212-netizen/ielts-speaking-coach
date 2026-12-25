'use client';

import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import {
  listeningCardItemText,
  listeningCardScoreText,
  splitListeningCardScore,
} from '@/lib/listening-card-facts.mjs';
import { listeningResumeCardCopy } from '@/lib/listening-resume-card.mjs';
import { useFullTestGate } from '@/lib/use-full-test-gate';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { AttemptsHistoryNotice, LISTENING_HISTORY_UNAVAILABLE_CTA, attemptsLookupFailedFor, noteAttemptsLookup, withoutAttemptHistory } from '../attempts-history-notice';
import { ListeningTestsShell } from './page-shell';

const PAGE_LIMIT = 100;
const MAX_PAGES = 20;

interface RawListeningTest {
  id?: unknown;
  test_id?: unknown;
  title?: unknown;
  band_target?: unknown;
  themes?: unknown;
  source_item_count?: unknown;
  user_best_score?: unknown;
  max_score?: unknown;
  score_mode?: unknown;
  self_check_count?: unknown;
  user_attempt_count?: unknown;
  user_submitted_attempt_count?: unknown;
  user_has_resumable_attempt?: unknown;
  user_latest_attempt_id?: unknown;
}

export interface ListeningTest {
  key: string;
  id: string;
  catalogId: string;
  title: string;
  bandTarget: string | null;
  themes: string | null;
  sourceItemCount: number | null;
  bestScore: string | null;
  maxScore: string | null;
  scoreMode: string;
  selfCheckCount: number;
  attemptCount: number;
  submittedAttemptCount: number;
  hasResumableAttempt: boolean;
  latestAttemptId: string | null;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; tests: ListeningTest[]; historyUnavailable: boolean }
  | { status: 'error' };

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function displayValue(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return textValue(value) || null;
}

function nonNegativeInteger(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function themeSummary(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  return Object.values(value)
    .filter(Boolean)
    .slice(0, 3)
    .map((item) => displayValue(item) || '')
    .filter(Boolean)
    .join(' · ');
}

export function normalizeTests(items: unknown[]): ListeningTest[] {
  return items.flatMap((value, index) => {
    const raw: RawListeningTest = value && typeof value === 'object' ? value : {};
    const id = textValue(raw?.id);
    if (!id) return [];
    return [{
      key: `${id}-${index}`,
      id,
      catalogId: textValue(raw?.test_id),
      title: textValue(raw?.title) || 'Bài thi chưa có tên',
      bandTarget: displayValue(raw?.band_target),
      themes: themeSummary(raw?.themes) || null,
      sourceItemCount: nonNegativeInteger(raw?.source_item_count) || null,
      bestScore: raw?.user_best_score == null ? null : displayValue(raw.user_best_score),
      maxScore: displayValue(raw?.max_score),
      scoreMode: textValue(raw?.score_mode),
      selfCheckCount: nonNegativeInteger(raw?.self_check_count),
      attemptCount: nonNegativeInteger(raw?.user_attempt_count),
      submittedAttemptCount: nonNegativeInteger(raw?.user_submitted_attempt_count),
      hasResumableAttempt: raw?.user_has_resumable_attempt === true,
      latestAttemptId: textValue(raw?.user_latest_attempt_id) || null,
    }];
  });
}

export async function fetchAllTests(signal: AbortSignal): Promise<unknown[]> {
  const all: unknown[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const payload = await window.api.getWith<unknown>(
      `/api/listening/tests?test_type=full&limit=${PAGE_LIMIT}&offset=${offset}`,
      undefined,
      { signal },
    );
    const items = payload && typeof payload === 'object'
      ? (payload as { items?: unknown }).items
      : null;
    const pageItems = Array.isArray(items) ? items : [];
    all.push(...pageItems);
    // One page without history makes the whole list unknown until the page is reloaded.
    noteAttemptsLookup(signal, payload);
    if (pageItems.length < PAGE_LIMIT) return all;
    offset += PAGE_LIMIT;
  }
  throw new Error(
    `Danh sách vượt ${MAX_PAGES * PAGE_LIMIT} mục — chưa tải hết, `
    + 'cần phân trang trên giao diện thay vì tải một lượt.',
  );
}

export function ListeningTestsBehavior() {
  const { status, user } = useAuth();

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  const accountKey = status === 'signed-in' && user?.id ? user.id : null;
  return <ListeningTestsLibrary accountKey={accountKey} key={accountKey || status} />;
}

function ListeningTestsLibrary({ accountKey }: { accountKey: string | null }) {
  const [filter, setFilter] = useState<'all' | 'new' | 'done'>('all');
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  // D-328: say on the card, before the click, that a full test needs a wider
  // screen (PHONEGATE-0081). Measured once for the whole list; no analytics.
  const needsWiderScreen = useFullTestGate().decision === 'blocked';
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (!accountKey) {
      setState({ status: 'loading' });
      return undefined;
    }

    const controller = new AbortController();
    let disposed = false;
    setState({ status: 'loading' });

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (listening full tests)',
      );
      if (!ready || disposed) {
        if (!disposed) setState({ status: 'error' });
        return;
      }

      try {
        const items = await fetchAllTests(controller.signal);
        const historyUnavailable = attemptsLookupFailedFor(controller.signal);
        if (disposed) return;
        setState({ status: 'ready', tests: normalizeTests(withoutAttemptHistory(items, historyUnavailable)), historyUnavailable });
      } catch (caught: unknown) {
        if (disposed || (caught instanceof DOMException && caught.name === 'AbortError')) return;
        // The learner sees one fixed sentence; technical detail stays in the console.
        console.warn('[listening full tests] list load failed', caught);
        setState({ status: 'error' });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [accountKey, retryToken]);

  const tests = state.status === 'ready' ? state.tests : [];
  const historyUnavailable = state.status === 'ready' && state.historyUnavailable;
  const filteredTests = historyUnavailable ? tests : tests.filter((test) => {
    const submitted = test.submittedAttemptCount > 0;
    if (filter === 'done') return submitted;
    if (filter === 'new') return !submitted;
    return true;
  });
  const totalCount = state.status === 'ready' ? tests.length : null;

  return (
    <ListeningTestsShell totalCount={totalCount}>
      {state.status === 'loading' ? (
        <div className="empty-state" id="state-loading" role="status">Đang tải danh sách Full test…</div>
      ) : null}
      {state.status === 'error' ? (
        <div className="error-banner" id="state-error" role="alert">
          Không tải được danh sách Full test. Vui lòng thử lại.{' '}
          <button type="button" onClick={() => setRetryToken((value) => value + 1)}>Thử lại</button>
        </div>
      ) : null}
      {state.status === 'ready' && !tests.length ? (
        <div className="empty-state" id="state-empty" role="status">
          <p><strong>Chưa có test nào sẵn sàng.</strong></p>
          <p>Hãy quay lại sau khi admin xuất bản test mới.</p>
        </div>
      ) : null}
      {state.status === 'ready' && tests.length ? (
        <section className="lt-library" id="lt-library" aria-labelledby="lt-library-title">
          <div className="lt-toolbar">
            <div>
              <p className="eyebrow">THƯ VIỆN FULL TEST</p>
              <h2 id="lt-library-title">Chọn đề thi</h2>
            </div>
            {historyUnavailable ? null : <div className="lt-filter" role="group" aria-label="Lọc full test">
              {([
                ['all', 'Tất cả'],
                ['new', 'Chưa làm'],
                ['done', 'Đã làm'],
              ] as const).map(([value, label]) => (
                <button
                  aria-pressed={filter === value}
                  className={`lt-filter__button${filter === value ? ' is-active' : ''}`}
                  data-filter={value}
                  key={value}
                  onClick={() => setFilter(value)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>}
          </div>
          {historyUnavailable ? <AttemptsHistoryNotice /> : null}
          <p className="lt-visible-count" id="lt-visible-count" aria-live="polite">
            {filteredTests.length} đề thi
          </p>
          <div id="lt-grid" className="lt-grid">
            {!filteredTests.length ? (
              <p className="lt-filter-empty">Không có đề nào trong nhóm này.</p>
            ) : null}
            {filteredTests.map((test) => {
              const attempted = test.submittedAttemptCount > 0;
              const resumable = test.hasResumableAttempt;
              const cardCopy = listeningResumeCardCopy({
                resumable,
                attempted,
                doneStatus: 'Đã làm',
                startLabel: 'Bắt đầu test',
              });
              const itemFact = listeningCardItemText(test);
              const scoreSegments = splitListeningCardScore(listeningCardScoreText(test));
              return (
                <article
                  className="lt-card"
                  data-status={attempted ? 'done' : 'new'}
                  data-test-id={test.id}
                  key={test.key}
                >
                  <div className="lt-card__head">
                    <div className="lt-card-code">FULL TEST</div>
                    {historyUnavailable ? null : (
                      <span className={`lt-card-status${!resumable && attempted ? ' is-done' : ''}`}>
                        {cardCopy.statusLabel}
                      </span>
                    )}
                  </div>
                  <h3 className="lt-card-title">{test.title}</h3>
                  <div className="lt-card-facts" aria-label="Cấu trúc đề thi">
                    <span>4 sections</span>
                    {itemFact ? <span>{itemFact}</span> : null}
                    <span>~30 phút</span>
                    {test.bandTarget ? <span>Band {test.bandTarget}</span> : null}
                  </div>
                  {test.themes ? <p className="lt-card-theme">{test.themes}</p> : null}
                  <div className="lt-card-stats">
                    {scoreSegments ? (
                      <span>
                        {scoreSegments.prefix}
                        {scoreSegments.highlight ? <strong>{scoreSegments.highlight}</strong> : null}
                        {scoreSegments.suffix}
                      </span>
                    ) : null}
                    {cardCopy.resumeHint ? <span>{cardCopy.resumeHint}</span> : null}
                    {needsWiderScreen && !resumable ? (
                      <span className="lt-card-device">Cần máy tính hoặc máy tính bảng xoay ngang</span>
                    ) : null}
                    {test.submittedAttemptCount > 0 ? (
                      <span><strong>{test.submittedAttemptCount}</strong> lượt làm</span>
                    ) : !cardCopy.resumeHint && !historyUnavailable ? (
                      <span>Chưa làm</span>
                    ) : null}
                  </div>
                  <div className="lt-card-actions">
                    <a
                      className="lt-card-cta"
                      href={admitCorePlayer('listening_test', { id: test.id, from: 'full' })}
                    >
                      {historyUnavailable ? LISTENING_HISTORY_UNAVAILABLE_CTA : resumable ? cardCopy.ctaLabel : <>{attempted ? 'Làm lại' : 'Bắt đầu test'}</>} <span aria-hidden="true">→</span>
                    </a>
                    <a
                      className="lt-card-cta secondary"
                      href={admitCorePlayer('listening_dictation', { test_id: test.id, from: 'full' })}
                    >
                      Chép chính tả
                    </a>
                    {!historyUnavailable && attempted && test.latestAttemptId ? (
                      <a
                        className="lt-card-cta secondary lt-card-cta--review"
                        href={`/listening/review?attempt_id=${encodeURIComponent(test.latestAttemptId)}`}
                      >
                        Xem chữa bài <span aria-hidden="true">→</span>
                      </a>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}
    </ListeningTestsShell>
  );
}
