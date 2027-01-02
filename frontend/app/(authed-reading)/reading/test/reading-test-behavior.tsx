'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';

import { formatVnDate } from '@/lib/account-model.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { positiveReadingInt, summarizeReadingMeta } from '@/lib/reading-test-meta.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { ReadingTestShell } from './page-shell';

export const READING_KIND_FULL = 'Full test';
export const READING_KIND_MINI = 'Mini test';

const MODULE_LABEL: Record<string, string> = {
  academic: 'Academic',
  general_training: 'General Training',
};

interface RawTest {
  id?: unknown;
  test_id?: unknown;
  title?: unknown;
  module?: unknown;
  passage_count?: unknown;
  total_questions?: unknown;
  time_limit_minutes?: unknown;
  band_target?: unknown;
  user_best_score?: unknown;
  user_best_total?: unknown;
  user_attempt_count?: unknown;
  user_submitted_attempt_count?: unknown;
  user_has_resumable_attempt?: unknown;
  user_latest_attempt_id?: unknown;
}

export interface ReadingTest {
  key: string;
  testId: string;
  title: string;
  moduleLabel: string | null;
  passageCount: number | null;
  totalQuestions: number | null;
  timeLimitMinutes: number | null;
  bandTarget: string | null;
  bestScore: number | null;
  bestTotal: number | null;
  attemptCount: number;
  submittedAttemptCount: number;
  hasResumableAttempt: boolean;
  latestAttemptId: string | null;
}

interface RecentReadingAttempt {
  key: string;
  title: string;
  kind: string;
  submittedAt: string;
  scoreText: string;
  href: string;
}

interface ResumeReadingItem {
  key: string;
  title: string;
  startedAtText: string | null;
  href: string;
}

const MAX_RESUME_ITEMS = 3;

const RESUME_STARTED_FORMAT = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; tests: ReadingTest[]; total: number; attemptsLookupFailed: boolean }
  | { status: 'error' };

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function nullableScore(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function normalizeAttemptsLookupFailed(payload: unknown): boolean {
  return Boolean(payload && typeof payload === 'object' && (payload as { attempts_lookup_failed?: unknown }).attempts_lookup_failed === true);
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function displayValue(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return textValue(value) || null;
}

function normalizeTests(payload: unknown, attemptsLookupFailed = false): ReadingTest[] {
  const items = payload && typeof payload === 'object'
    ? (payload as { items?: unknown }).items
    : null;
  if (!Array.isArray(items)) return [];

  return items.flatMap((raw: RawTest, index) => {
    const testId = textValue(raw?.test_id);
    if (!testId) return [];
    const id = textValue(raw?.id);
    const module = textValue(raw?.module);
    return [{
      key: `${id || testId}-${index}`,
      testId,
      title: textValue(raw?.title) || 'Full Test',
      moduleLabel: module ? (MODULE_LABEL[module] || module) : null,
      passageCount: positiveReadingInt(raw?.passage_count),
      totalQuestions: positiveReadingInt(raw?.total_questions),
      timeLimitMinutes: positiveReadingInt(raw?.time_limit_minutes),
      bandTarget: displayValue(raw?.band_target),
      bestScore: attemptsLookupFailed ? null : nullableScore(raw?.user_best_score),
      bestTotal: attemptsLookupFailed ? null : positiveReadingInt(raw?.user_best_total),
      attemptCount: attemptsLookupFailed ? 0 : nonNegInt(raw?.user_attempt_count),
      submittedAttemptCount: attemptsLookupFailed ? 0 : nonNegInt(raw?.user_submitted_attempt_count),
      hasResumableAttempt: attemptsLookupFailed ? false : raw?.user_has_resumable_attempt === true,
      latestAttemptId: attemptsLookupFailed ? null : (textValue(raw?.user_latest_attempt_id) || null),
    }];
  });
}

function normalizeTotal(payload: unknown, shown: number): number {
  if (!payload || typeof payload !== 'object') return shown;
  const total = (payload as { total?: unknown }).total;
  return typeof total === 'number' && Number.isFinite(total) && total >= 0
    ? total
    : shown;
}

function formatAttemptResult(result: unknown): string {
  if (!result || typeof result !== 'object') return 'Đã nộp';
  const raw = result as { band?: unknown; correct?: unknown; total?: unknown };
  if (typeof raw.band === 'number' && Number.isFinite(raw.band)) {
    return `Band ${raw.band.toFixed(1)}`;
  }
  if (
    typeof raw.correct === 'number'
    && Number.isFinite(raw.correct)
    && typeof raw.total === 'number'
    && Number.isFinite(raw.total)
  ) {
    return `${raw.correct}/${raw.total}`;
  }
  return 'Đã nộp';
}

function safeRelativeHref(value: unknown): string | null {
  const href = textValue(value);
  return /^\/(?![/\\])/.test(href) ? href : null;
}

function formatResumeStartedAt(value: unknown): string | null {
  const raw = textValue(value);
  if (!raw) return null;
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? RESUME_STARTED_FORMAT.format(new Date(timestamp)) : null;
}

function normalizeResumeItems(payload: unknown): ResumeReadingItem[] {
  if (!payload || typeof payload !== 'object') return [];
  const root = payload as { resume?: unknown; degraded?: unknown };
  if (Array.isArray(root.degraded) && root.degraded.includes('resume')) return [];
  if (!Array.isArray(root.resume)) return [];

  return root.resume.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object') return [];
    const raw = entry as { title?: unknown; href?: unknown; updated_at?: unknown };
    const href = safeRelativeHref(raw.href);
    if (!href) return [];
    return [{
      key: `${href}-${index}`,
      title: textValue(raw.title) || 'Bài Reading',
      startedAtText: formatResumeStartedAt(raw.updated_at),
      href,
    }];
  }).slice(0, MAX_RESUME_ITEMS);
}

/** The hub answers 200 and names the parts it could not read: an empty list there is not "none". */
function hasUnreadAttempts(payload: unknown): boolean {
  const degraded = payload && typeof payload === 'object'
    ? (payload as { degraded?: unknown }).degraded
    : null;
  return Array.isArray(degraded) && (degraded.includes('resume') || degraded.includes('history'));
}

function normalizeRecentAttempts(payload: unknown): RecentReadingAttempt[] {
  const history = payload && typeof payload === 'object'
    ? (payload as { history?: unknown }).history
    : null;
  if (!Array.isArray(history)) return [];

  return history.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object') return [];
    const raw = entry as {
      title?: unknown;
      kind?: unknown;
      submitted_at?: unknown;
      result?: unknown;
      href?: unknown;
    };
    const href = textValue(raw.href);
    if (!href.startsWith('/reading/review?')) return [];
    return [{
      key: `${href}-${index}`,
      title: textValue(raw.title) || 'Bài thi Reading',
      kind: textValue(raw.kind) || 'Bài đã nộp',
      // LIS-ANALYTICS-VN-DATE-1: dd/mm/yyyy on the Vietnam calendar day;
      // a missing or unreadable date stays '' so the card says "ĐÃ NỘP".
      submittedAt: formatVnDate(textValue(raw.submitted_at)) ?? '',
      scoreText: formatAttemptResult(raw.result),
      href,
    }];
  });
}

export function ReadingTestBehavior() {
  const { status, user } = useAuth();

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  const accountKey = status === 'signed-in' && user?.id ? user.id : null;
  return <ReadingTestLibrary accountKey={accountKey} key={accountKey || status} />;
}

/** The tests, the open attempts and the last submissions; shared by both trees. */
export function useReadingTests(accountKey: string | null) {
  const [module, setModule] = useState('');
  const [retryToken, setRetryToken] = useState(0);
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [resumeItems, setResumeItems] = useState<ResumeReadingItem[]>([]);
  const [recentAttempts, setRecentAttempts] = useState<RecentReadingAttempt[]>([]);
  const [historyRetryToken, setHistoryRetryToken] = useState(0);
  const [historyFailed, setHistoryFailed] = useState(false);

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
        'window.api (reading full tests)',
      );
      if (!ready || disposed) {
        if (!disposed) setState({ status: 'error' });
        return;
      }

      const query = new URLSearchParams();
      if (module) query.set('module', module);
      query.set('limit', '50');
      query.set('test_type', 'full');

      try {
        const payload = await withDeadline(window.api.getWith<unknown>(
          `/api/reading/test?${query.toString()}`,
          undefined,
          { signal: controller.signal },
        ));
        if (disposed) return;
        const attemptsLookupFailed = normalizeAttemptsLookupFailed(payload);
        const tests = normalizeTests(payload, attemptsLookupFailed);
        setState({
          status: 'ready',
          tests,
          total: normalizeTotal(payload, tests.length),
          attemptsLookupFailed,
        });
      } catch (caught: unknown) {
        if (disposed || (caught instanceof DOMException && caught.name === 'AbortError')) return;
        setState({ status: 'error' });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [accountKey, module, retryToken]);

  useEffect(() => {
    if (!accountKey) {
      setResumeItems([]);
      setRecentAttempts([]);
      setHistoryFailed(false);
      return undefined;
    }

    const controller = new AbortController();
    let disposed = false;

    (async () => {
      const ready = await whenGlobalReady(
        () => !!window.api?.getWith,
        'window.api (reading recent attempts)',
      );
      if (!ready || disposed) return;

      try {
        const payload = await withDeadline(window.api.getWith<unknown>(
          '/api/student/skill-hub?skill=reading',
          undefined,
          { signal: controller.signal },
        ));
        if (!disposed) {
          setResumeItems(normalizeResumeItems(payload));
          setRecentAttempts(normalizeRecentAttempts(payload));
          setHistoryFailed(hasUnreadAttempts(payload));
        }
      } catch (caught: unknown) {
        // D-419: say so instead of silently hiding the resume card and history.
        // Keep what was already shown; an abort on unmount is not a failure.
        if (disposed || (caught instanceof DOMException && caught.name === 'AbortError')) return;
        setHistoryFailed(true);
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [accountKey, historyRetryToken]);

  return {
    state, module, setModule, resumeItems, recentAttempts, historyFailed,
    retry: () => setRetryToken((value) => value + 1),
    retryHistory: () => setHistoryRetryToken((value) => value + 1),
  };
}

function ReadingTestLibrary({ accountKey }: { accountKey: string | null }) {
  const {
    state, module, setModule, resumeItems, recentAttempts, historyFailed, retry, retryHistory,
  } = useReadingTests(accountKey);
  const shown = state.status === 'ready' ? state.tests.length : 0;
  const total = state.status === 'ready' ? state.total : null;
  const { structureLabel, durationLabel } = state.status === 'ready'
    ? summarizeReadingMeta(state.tests)
    : { structureLabel: '—', durationLabel: '—' };
  const resultText = state.status === 'loading'
    ? 'Đang cập nhật danh sách…'
    : state.status === 'error'
      ? 'Không thể tải danh sách'
      : total !== null && total > shown
        ? `${total} đề thi đầy đủ · đang hiển thị ${shown}`
        : `${total} đề thi đầy đủ`;

  return (
    <ReadingTestShell
      totalCount={total ?? '—'}
      structureCount={structureLabel}
      durationCount={durationLabel}
    >
      {historyFailed ? (
        <p className="rv-error" id="reading-history-error" role="status">
          Chưa tải được bài đang làm và lịch sử.{' '}
          <button type="button" onClick={retryHistory}>Thử lại</button>
        </p>
      ) : null}
      {resumeItems.length ? (
        <section className="rv-library rv-resume" id="reading-resume" aria-labelledby="rv-resume-title">
          <header className="rv-library__toolbar">
            <div>
              <p className="rv-kicker">TIẾP TỤC BÀI ĐANG LÀM</p>
              <h2 id="rv-resume-title">Bài đang làm dở</h2>
            </div>
          </header>
          <div className="rv-resume__list" id="rv-resume-list">
            {resumeItems.map((item) => (
              <article className="rv-resume__item" key={item.key}>
                <div className="rv-resume__copy">
                  <h3 className="rv-resume__title">{item.title}</h3>
                  <p className="rv-resume__meta">
                    {item.startedAtText ? `Bắt đầu lúc ${item.startedAtText}` : 'Đang làm dở'}
                  </p>
                </div>
                <a className="rv-resume__cta" href={item.href}>
                  Làm tiếp <span aria-hidden="true">→</span>
                </a>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      <section className="rv-library" aria-labelledby="rv-library-title">
        <header className="rv-library__toolbar">
          <div>
            <p className="rv-kicker">ĐỀ THI ĐẦY ĐỦ</p>
            <h2 id="rv-library-title">Chọn đề và bắt đầu làm bài</h2>
            <p className="rv-result-count" id="rv-result-count" aria-live="polite">
              {resultText}
            </p>
          </div>
          <div className="rv-filters">
            <label>
              Mô-đun
              <select id="filter-module" value={module} onChange={(event) => setModule(event.target.value)}>
                <option value="">Tất cả</option>
                <option value="academic">Academic</option>
              </select>
            </label>
            <button
              className="rv-filter-reset"
              id="clear-filters"
              type="button"
              hidden={!module}
              onClick={() => setModule('')}
            >
              Xóa lọc
            </button>
          </div>
        </header>

      {state.status === 'loading' ? (
        <div className="rv-empty" id="state-loading">Đang chuẩn bị đề thi…</div>
      ) : null}
      {state.status === 'ready' && !state.tests.length ? (
        <div className="rv-empty" id="state-empty">
          <p>Chưa có bài thi nào.</p>
          <p style={{ marginTop: 8 }}>
            Bạn có thể luyện{' '}
            <Link
              href="/reading/vocab"
              style={{ color: 'var(--av-primary)', fontWeight: 600, textDecoration: 'underline' }}
            >
              Đọc theo từ vựng
            </Link>
            {' '}hoặc chọn nhóm bài luyện khác ở phía trên.
          </p>
        </div>
      ) : null}
      {state.status === 'error' ? (
        <div className="rv-error" id="state-error" role="alert">Không tải được danh sách bài thi. Vui lòng thử lại. <button type="button" onClick={retry}>Thử lại</button></div>
      ) : null}
      {state.status === 'ready' && state.tests.length ? (
        <div className="rv-grid rv-grid--tests" id="rv-grid">
          {state.tests.map((test) => (
            <a
              aria-label={`Bắt đầu bài thi ${test.title}`}
              className="rv-card"
              href={admitCorePlayer('reading_exam', { test_id: test.testId, from: 'full' })}
              key={test.key}
            >
              <div className="rv-card__top">
                <span className="rv-card__code">FULL TEST</span>
                {test.moduleLabel ? <span className="rv-pill is-brand">{test.moduleLabel}</span> : null}
              </div>
              <h3>{test.title}</h3>
              <div className="rv-card__facts" aria-label="Cấu trúc đề thi">
                <span><strong>{test.passageCount ?? '—'}</strong> đoạn văn</span>
                <span><strong>{test.totalQuestions ?? '—'}</strong> câu hỏi</span>
                <span><strong>{test.timeLimitMinutes ?? '—'}</strong> phút</span>
              </div>
              <div className="rv-card__footer">
                <span className="rv-card__code">
                  {test.bandTarget ? `MỤC TIÊU BAND ${test.bandTarget}` : (test.moduleLabel === 'General Training' ? 'GENERAL TRAINING' : 'ACADEMIC READING')}
                </span>
                <span className="rv-card__cta">Bắt đầu bài thi <span aria-hidden="true">→</span></span>
              </div>
            </a>
          ))}
        </div>
      ) : null}
      </section>

      {recentAttempts.length ? (() => {
        const hasMiniAttempt = recentAttempts.some((attempt) => attempt.kind === READING_KIND_MINI);
        const hasOtherAttempt = recentAttempts.some(
          (attempt) => attempt.kind !== READING_KIND_FULL && attempt.kind !== READING_KIND_MINI,
        );
        const recentKindNote = [
          hasMiniAttempt ? 'Gồm cả Mini test' : null,
          hasOtherAttempt ? 'Gồm cả bài luyện khác' : null,
        ].filter(Boolean).join(' · ');
        return (
          <section className="rv-library" id="recent-attempts" aria-labelledby="rv-recent-title">
            <header className="rv-library__toolbar">
              <div>
                <p className="rv-kicker">LỊCH SỬ BÀI LÀM</p>
                <h2 id="rv-recent-title">Bài đã làm gần đây</h2>
                <p className="rv-result-count">{recentAttempts.length} lượt gần nhất</p>
                {recentKindNote ? <p className="rv-result-count">{recentKindNote}</p> : null}
              </div>
            </header>
            <div className="rv-grid rv-grid--tests" id="rv-recent-grid">
              {recentAttempts.map((attempt) => (
                <a
                  aria-label={`Xem lại bài ${attempt.title}`}
                  className="rv-card"
                  href={attempt.href}
                  key={attempt.key}
                >
                  <div className="rv-card__top">
                    <span className="rv-card__code">{attempt.submittedAt || 'ĐÃ NỘP'}</span>
                    <span className="rv-pill is-brand">{attempt.kind}</span>
                  </div>
                  <h3>{attempt.title}</h3>
                  <div className="rv-card__footer">
                    <span className="rv-card__code">{attempt.scoreText}</span>
                    <span className="rv-card__cta">Xem bài đã làm <span aria-hidden="true">→</span></span>
                  </div>
                </a>
              ))}
            </div>
          </section>
        );
      })() : null}
    </ReadingTestShell>
  );
}
