'use client';

import { Fragment, useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { positiveReadingInt, summarizeReadingMeta } from '@/lib/reading-test-meta.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { ReadingMiniTestShell } from './page-shell';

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

export interface ReadingMiniTest {
  key: string;
  testId: string;
  title: string;
  lesson: number | null;
  moduleLabel: string | null;
  passageCount: number;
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

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; tests: ReadingMiniTest[]; total: number; attemptsLookupFailed: boolean }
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

function normalizeTests(payload: unknown, attemptsLookupFailed = false): ReadingMiniTest[] {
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
      title: (textValue(raw?.title).startsWith(`${testId} — `) ? textValue(raw?.title).slice(testId.length + 3) : textValue(raw?.title)) || 'Mini Test',
      lesson: /^ILR-RDG-LSN-L\d{2}$/.test(testId) ? Number(testId.slice(-2)) : null,
      moduleLabel: module ? (MODULE_LABEL[module] || module) : null,
      passageCount: positiveReadingInt(raw?.passage_count) || 1,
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

export function ReadingMiniTestBehavior() {
  const { status, user } = useAuth();

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  const accountKey = status === 'signed-in' && user?.id ? user.id : null;
  return <ReadingMiniTestLibrary accountKey={accountKey} key={accountKey || status} />;
}

/** The mini tests, lessons first; shared by both trees. */
export function useReadingMiniTests(accountKey: string | null) {
  const [module, setModule] = useState('');
  const [retryToken, setRetryToken] = useState(0);
  const [state, setState] = useState<LoadState>({ status: 'loading' });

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
        'window.api (reading mini tests)',
      );
      if (!ready || disposed) {
        if (!disposed) setState({ status: 'error' });
        return;
      }

      const query = new URLSearchParams();
      if (module) query.set('module', module);
      query.set('limit', '50');
      query.set('test_type', 'mini');

      try {
        const payload = await withDeadline(window.api.getWith<unknown>(
          `/api/reading/test?${query.toString()}`,
          undefined,
          { signal: controller.signal },
        ));
        if (disposed) return;
        const attemptsLookupFailed = normalizeAttemptsLookupFailed(payload);
        const tests = normalizeTests(payload, attemptsLookupFailed).sort((a, b) => (a.lesson ?? 1000) - (b.lesson ?? 1000) || (a.testId.startsWith('ILR-RDG-DRL-') && b.testId.startsWith('ILR-RDG-DRL-') ? a.testId.localeCompare(b.testId) : 0));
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

  return { state, module, setModule, retry: () => setRetryToken((value) => value + 1) };
}

function ReadingMiniTestLibrary({ accountKey }: { accountKey: string | null }) {
  const { state, module, setModule, retry } = useReadingMiniTests(accountKey);
  const shown = state.status === 'ready' ? state.tests.length : 0;
  const total = state.status === 'ready' ? state.total : null;
  const { durationLabel } = state.status === 'ready'
    ? summarizeReadingMeta(state.tests)
    : { durationLabel: '—' };
  const resultText = state.status === 'loading'
    ? 'Đang cập nhật danh sách…'
    : state.status === 'error'
      ? 'Không thể tải danh sách'
      : total !== null && total > shown
        ? `${total} mini test · đang hiển thị ${shown}`
        : `${total} mini test`;

  return (
    <ReadingMiniTestShell
      durationCount={durationLabel}
      totalCount={total ?? '—'}
    >
      <section className="rv-library" aria-labelledby="rv-library-title">
        <header className="rv-library__toolbar">
          <div>
            <p className="rv-kicker">BÀI LUYỆN MỘT ĐOẠN</p>
            <h2 id="rv-library-title">Chọn một mini test</h2>
            <p className="rv-result-count" id="rv-result-count" aria-live="polite">{resultText}</p>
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
        <div className="rv-empty" id="state-loading">Đang chuẩn bị mini test…</div>
      ) : null}
      {state.status === 'ready' && !state.tests.length ? (
        <div className="rv-empty" id="state-empty">Chưa có mini test nào.</div>
      ) : null}
      {state.status === 'error' ? (
        <div className="rv-error" id="state-error" role="alert">Không tải được danh sách bài thi. Vui lòng thử lại. <button type="button" onClick={retry}>Thử lại</button></div>
      ) : null}
      {state.status === 'ready' && state.tests.length ? (
        <div className="rv-grid rv-grid--tests" id="rv-grid">
          {state.tests.map((test, index) => (
            <Fragment key={test.key}>
            {(index === 0 || Boolean(test.lesson) !== Boolean(state.tests[index - 1].lesson)) && <h3 className="rv-mini-group">{test.lesson ? 'Lộ trình bài học · theo thứ tự' : 'Luyện từng dạng bài'}</h3>}
            <a
              aria-label={`Bắt đầu mini test ${test.title}`}
              className="rv-card"
              href={admitCorePlayer('reading_exam', { test_id: test.testId, from: 'mini' })}
              key={test.key}
            >
              <div className="rv-card__top">
                <span className="rv-card__code">{test.lesson ? `BÀI ${String(test.lesson).padStart(2, '0')}` : 'LUYỆN DẠNG BÀI'}</span>
                {test.moduleLabel ? <span className="rv-pill is-brand">{test.moduleLabel}</span> : null}
              </div>
              <h3>{test.title}</h3>
              <div className="rv-card__facts" aria-label="Cấu trúc mini test">
                <span><strong>{test.passageCount}</strong> đoạn văn</span>
                <span><strong>{test.totalQuestions ?? '—'}</strong> câu hỏi</span>
                <span><strong>{test.timeLimitMinutes ?? '—'}</strong> phút</span>
              </div>
              <div className="rv-card__footer">
                <span className="rv-card__code">
                  {test.bandTarget ? `MỤC TIÊU BAND ${test.bandTarget}` : 'FOCUSED PRACTICE'}
                </span>
                <span className="rv-card__cta">Bắt đầu mini test <span aria-hidden="true">→</span></span>
              </div>
            </a></Fragment>
          ))}
        </div>
      ) : null}
      </section>
    </ReadingMiniTestShell>
  );
}
