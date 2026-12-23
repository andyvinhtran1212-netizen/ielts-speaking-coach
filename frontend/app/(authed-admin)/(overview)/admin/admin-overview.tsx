'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';

import { adminOverviewContext, adminOverviewHref } from '@/lib/admin-overview-context.mjs';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';

import { getAdminErrorLogStats } from '@/lib/admin-error-logs-api';
import {
  getAdminContentOverview,
  getAdminDashboardOverview,
  getAdminDashboardTrends,
} from '@/lib/admin-overview-api';
import {
  chartPoints,
  finiteNumber,
  formatInteger,
  formatTokens,
  normalizeBackend5xx24h,
  normalizeOpsPayload,
  normalizeOverviewPayload,
  normalizeTrendsPayload,
  partialFailureStats,
  partialFailureTiles,
  periodDelta,
  safeActivityLink,
} from '@/lib/admin-overview-model.mjs';

import styles from './admin-overview.module.css';
import { Backend5xxCard } from './backend-5xx-card';

const REFRESH_MS = 5 * 60 * 1000;
// Copy pending Content Manager review on the PR (PC-J216).
export const PARTIAL_FAILURE_COPY = {
  banner: (tiles: string) => `⚠ Một số số liệu chưa tải được: ${tiles}. Các mục này đang tạm ẩn số; hãy tải lại trang sau ít phút.`,
  unavailable: 'Chưa tải được',
  activityUnavailable: 'Chưa tải được hoạt động gần đây.',
};
type WindowDays = 7 | 30 | 90;
type Pane = 'ops' | 'content';
type SeriesKey = 'practices' | 'visitors' | 'tokens';
type LoadingScope = 'all' | 'windowed' | null;

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'lỗi không xác định');
}

function formatTimestamp(value: unknown) {
  if (typeof value !== 'string' || !value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('vi-VN', {
    hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
  });
}

function formatComputedAt(value: unknown) {
  if (typeof value !== 'string' || !value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('vi-VN');
}

function formatRelative(timestamp: number, now: number) {
  if (!timestamp) return '—';
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) return 'vừa cập nhật';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `Cập nhật ${minutes} phút trước`;
  return `Cập nhật ${Math.floor(minutes / 60)} giờ trước`;
}

function moveTabFocus<T extends string>(
  event: KeyboardEvent<HTMLButtonElement>,
  keys: readonly T[],
  current: T,
  select: (key: T) => void,
  idPrefix: string,
) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const focusedIndex = keys.findIndex((key) => event.currentTarget.id === `${idPrefix}${key}`);
  const currentIndex = focusedIndex >= 0 ? focusedIndex : Math.max(0, keys.indexOf(current));
  const nextIndex = event.key === 'Home' ? 0
    : event.key === 'End' ? keys.length - 1
      : event.key === 'ArrowRight' ? (currentIndex + 1) % keys.length
        : (currentIndex - 1 + keys.length) % keys.length;
  const next = keys[nextIndex];
  select(next);
  document.getElementById(`${idPrefix}${next}`)?.focus();
}

function Sparkline({ values }: { values: unknown[] }) {
  const points = chartPoints(values, 120, 28, 2) as Array<{ x: number; y: number }>;
  if (points.length < 2) {
    return <svg className="av-spark" viewBox="0 0 120 28" preserveAspectRatio="none" aria-hidden="true" />;
  }
  const last = points[points.length - 1];
  return (
    <svg className="av-spark" viewBox="0 0 120 28" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        className="av-spark__line"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={points.map((point) => `${point.x},${point.y}`).join(' ')}
      />
      <circle className="av-spark__dot" cx={last.x} cy={last.y} r="1.8" fill="currentColor" />
    </svg>
  );
}

function AreaChart({ values, label }: { values: unknown[]; label: string }) {
  const points = chartPoints(values, 640, 160, 6) as Array<{ x: number; y: number }>;
  if (points.length < 2) return <div className={cx('db-trends__empty', styles.trendsEmpty)}>Chưa có dữ liệu xu hướng.</div>;
  const line = points.map((point) => `${point.x},${point.y}`).join(' ');
  const area = `M${points[0].x},154 L${points.map((point) => `${point.x},${point.y}`).join(' L')} L${points[points.length - 1].x},154 Z`;
  return (
    <svg className="av-area" viewBox="0 0 640 160" preserveAspectRatio="none" role="img" aria-label={label}>
      <path className="av-area__fill" d={area} fill="currentColor" fillOpacity="0.12" stroke="none" />
      <polyline
        className="av-area__line"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={line}
      />
    </svg>
  );
}

function Delta({ values }: { values: unknown[] }) {
  const delta = periodDelta(values) as { pct: number | null; dir: 'up' | 'down' | 'flat' } | null;
  if (!delta) return null;
  const arrow = delta.dir === 'up' ? '▲' : delta.dir === 'down' ? '▼' : '→';
  return (
    <span className={cx(`db-delta is-${delta.dir}`, styles.metricDelta)}>
      {arrow}{delta.pct == null ? '' : ` ${Math.abs(delta.pct)}%`}
    </span>
  );
}

function MetricCard({
  label,
  scope,
  value,
  unit,
  href,
  series,
  loading,
  seriesLoading,
  children,
}: {
  label: string;
  scope?: string;
  value: string;
  unit?: string;
  href: string;
  series?: unknown[];
  loading?: boolean;
  seriesLoading?: boolean;
  children?: React.ReactNode;
}) {
  const busy = Boolean(loading || seriesLoading);
  return (
    <article
      className={cx(`db-card${loading ? ' is-loading' : ''}${seriesLoading ? ' is-series-loading' : ''}`, styles.metricCard)}
      aria-busy={busy || undefined}
    >
      <div className={cx('db-card__label', styles.metricLabel)}>{label}{scope && <span className={cx('db-card__scope', styles.metricScope)}>{scope}</span>}</div>
      <div className={cx('db-card__valrow', styles.metricValRow)}>
        <span className={cx('db-card__value', styles.metricValue)}>{value}</span>
        {unit && <span className={cx('db-card__unit', styles.metricUnit)}>{unit}</span>}
        {series && <Delta values={series} />}
      </div>
      {children}
      {series && <div className={cx('db-card__spark', styles.metricSpark)}><Sparkline values={series} /></div>}
      <Link className={cx('db-card__link', styles.metricLink)} href={href}>Xem chi tiết →</Link>
    </article>
  );
}

const SKILL_LINKS = {
  speaking: '/admin/speaking',
  writing: '/admin/writing',
  reading: '/admin/reading',
  listening: '/admin/listening',
  vocab: '/admin/vocab',
  grammar: '/admin/grammar',
};

function SkillCard({ name, children }: { name: keyof typeof SKILL_LINKS; children: React.ReactNode }) {
  const labels = { speaking: 'Speaking', writing: 'Writing', reading: 'Reading', listening: 'Listening', vocab: 'Vocab', grammar: 'Grammar' };
  return (
    <Link href={SKILL_LINKS[name]} className={cx('admin-hub-card', styles.skillCard)} data-skill={name}>
      <h3>{labels[name]}</h3>
      <div className={cx('skill-stats', styles.skillStats)}>{children}</div>
      <div className={cx('meta', styles.skillMeta)}><span className={cx('adm-status-pill is-live', styles.statusPill)}>LIVE</span></div>
    </Link>
  );
}

function Unavailable() {
  return (
    <span className={cx('ov-unavailable', styles.unavailable)} title={PARTIAL_FAILURE_COPY.unavailable} data-unavailable="">
      <span aria-hidden="true">— ⚠</span>
      <span className={cx('ov-visually-hidden', styles.visuallyHidden)}>{PARTIAL_FAILURE_COPY.unavailable}</span>
    </span>
  );
}

function SkillStat({
  label,
  value,
  format,
  unavailable,
}: {
  label: string;
  value: unknown;
  format?: (value: number) => string;
  unavailable?: boolean;
}) {
  const normalized = finiteNumber(value);
  return (
    <div>
      <span className={cx('stat-label', styles.statLabel)}>{label}</span>
      <span className={cx('stat-num', styles.statNum)}>
        {unavailable ? <Unavailable /> : normalized == null ? '—' : format ? format(normalized) : String(value)}
      </span>
    </div>
  );
}

function ActivityFeed({ data, error, unavailable }: { data: any[]; error: string | null; unavailable?: boolean }) {
  if (error) return <div className={cx('activity-empty', styles.activityEmpty)} role="alert">Không tải được dữ liệu: {error}</div>;
  if (!data.length && unavailable) return <div className={cx('activity-empty', styles.activityEmpty)}>{PARTIAL_FAILURE_COPY.activityUnavailable}</div>;
  if (!data.length) return <div className={cx('activity-empty', styles.activityEmpty)}>Chưa có hoạt động nào trong 30 ngày qua.</div>;
  return (
    <div>
      {data.map((row, index) => {
        const link = safeActivityLink(row.link) as string | null;
        const skill = typeof row.skill === 'string' ? row.skill : '—';
        const skillClass = skill === 'speaking' ? 'is-speaking'
          : skill === 'writing' ? 'is-writing'
            : skill === 'listening' ? 'is-listening' : '';
        const user = typeof row.user_email === 'string' && row.user_email
          ? row.user_email
          : row.user_id ? `${String(row.user_id).slice(0, 8)}…` : 'anon';
        const score = row.score == null ? '—'
          : typeof row.score === 'number' ? row.score.toFixed(1) : String(row.score);
        const content = (
          <>
            <span className={cx('ts', styles.activityTs)}>{formatTimestamp(row.timestamp)}</span>
            <span>
              <span className={cx(`skill-chip ${skillClass}`, styles.skillChip)}>{skill}</span>
              <span>{typeof row.action === 'string' && row.action ? row.action : 'Hoạt động'} · {user}</span>
            </span>
            <span className={cx('score', styles.activityScore)}>{score}</span>
          </>
        );
        const key = `${String(row.timestamp)}-${String(row.user_id || '')}-${index}`;
        return link
          ? <Link className={cx('activity-row', styles.activityRow)} href={link} key={key}>{content}</Link>
          : <div className={cx('activity-row is-static', styles.activityRow)} key={key}>{content}</div>;
      })}
    </div>
  );
}

export function AdminOverview() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const context = adminOverviewContext(params || undefined);
  const windowDays = context.windowDays as WindowDays;
  const pane = context.pane as Pane;
  // Native replaceState is integrated with Next useSearchParams. Commit the
  // query synchronously so a second control cannot overwrite a pending change.
  const setWindowDays = (days: WindowDays) => {
    const latest = adminOverviewContext(new URLSearchParams(window.location.search));
    window.history.replaceState(null, '', adminOverviewHref({ window: days, pane: latest.pane }));
  };
  const setPane = (next: Pane) => {
    const latest = adminOverviewContext(new URLSearchParams(window.location.search));
    window.history.replaceState(null, '', adminOverviewHref({ window: latest.windowDays, pane: next }));
  };
  const [seriesKey, setSeriesKey] = useState<SeriesKey>('practices');
  const [ops, setOps] = useState<any>(null);
  const [trends, setTrends] = useState<any>(null);
  const [overview, setOverview] = useState<any>(null);
  const [backend5xx, setBackend5xx] = useState<any>(null);
  const [opsError, setOpsError] = useState<string | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [loadingScope, setLoadingScope] = useState<LoadingScope>('all');
  const [trendsLoading, setTrendsLoading] = useState(true);
  const [contentLoading, setContentLoading] = useState(true);
  const [clock, setClock] = useState(() => Date.now());
  const opsSequence = useRef(0);
  const contentSequence = useRef(0);
  const loadedAccount = useRef('');
  const selectedWindow = useRef<WindowDays>(windowDays);
  const loadedWindow = useRef<WindowDays>(windowDays);
  const lastContentAt = useRef(0);

  const loadOps = useCallback(async (days: WindowDays, scope: Exclude<LoadingScope, null>) => {
    const requestId = ++opsSequence.current;
    setLoadingScope(scope);
    setOpsError(null);
    setTrendsLoading(true);
    if (scope === 'windowed') setTrends(null);
    const opsRequest = getAdminDashboardOverview(days);
    const trendsRequest = getAdminDashboardTrends(days);

    void trendsRequest
      .then((value) => {
        if (requestId === opsSequence.current) setTrends(normalizeTrendsPayload(value));
      })
      .catch((caught) => {
        if (requestId !== opsSequence.current) return;
        console.error('[admin-overview] trends fetch failed:', caught);
        setTrends(null);
      })
      .finally(() => {
        if (requestId === opsSequence.current) setTrendsLoading(false);
      });

    try {
      const value = await opsRequest;
      if (requestId !== opsSequence.current) return;
      setOps(normalizeOpsPayload(value, days));
    } catch (caught) {
      if (requestId !== opsSequence.current) return;
      setOpsError(`Không tải được số liệu: ${messageOf(caught)}`);
    } finally {
      if (requestId === opsSequence.current) setLoadingScope(null);
    }
  }, []);

  const loadContent = useCallback(async () => {
    const requestId = ++contentSequence.current;
    setContentLoading(true);
    setOverviewError(null);
    const statsRequest = getAdminErrorLogStats();
    void statsRequest
      .then((statsValue) => {
        if (requestId === contentSequence.current) {
          setBackend5xx(normalizeBackend5xx24h(statsValue));
        }
      })
      .catch(() => {
        if (requestId === contentSequence.current) {
          setBackend5xx(normalizeBackend5xx24h(null));
        }
      });
    try {
      const value = await getAdminContentOverview();
      if (requestId !== contentSequence.current) return;
      setOverview(normalizeOverviewPayload(value));
      lastContentAt.current = Date.now();
      setClock(Date.now());
    } catch (caught) {
      if (requestId !== contentSequence.current) return;
      console.error('[admin-overview] overview fetch failed:', caught);
      setOverviewError(messageOf(caught));
    } finally {
      if (requestId === contentSequence.current) setContentLoading(false);
    }
  }, []);

  const loadAll = useCallback((scope: Exclude<LoadingScope, null>) => {
    void Promise.all([loadOps(windowDays, scope), loadContent()]);
  }, [loadContent, loadOps, windowDays]);

  useEffect(() => {
    loadedAccount.current = profile.id;
    loadedWindow.current = selectedWindow.current;
    setOps(null);
    setTrends(null);
    setOverview(null);
    setBackend5xx(null);
    lastContentAt.current = 0;
    void Promise.all([
      loadOps(selectedWindow.current, 'all'),
      loadContent(),
    ]);
    return () => {
      opsSequence.current += 1;
      contentSequence.current += 1;
    };
  }, [loadContent, loadOps, profile.id]);

  useEffect(() => {
    selectedWindow.current = windowDays;
    if (loadedAccount.current !== profile.id || loadedWindow.current === windowDays) return;
    loadedWindow.current = windowDays;
    void loadOps(windowDays, 'windowed');
  }, [loadOps, profile.id, windowDays]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const start = () => {
      stop();
      timer = setInterval(() => {
        if (document.visibilityState === 'visible') void loadContent();
      }, REFRESH_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (Date.now() - lastContentAt.current >= REFRESH_MS) void loadContent();
        start();
      } else {
        stop();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (document.visibilityState === 'visible') start();
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [loadContent, profile.id]);

  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const series = trends?.[seriesKey] || [];
  const skills = overview?.skills || {};
  const students = overview?.students || {};
  const errors = overview?.errors || {};
  const accessCodes = overview?.accessCodes || {};
  const codeMix = accessCodes.by_type || {};
  const failedStats = partialFailureStats(overview?.partialFailures) as Set<string>;
  const failedTiles = partialFailureTiles(overview?.partialFailures) as string[];
  const failed = (stat: string) => failedStats.has(stat);
  const anyLoading = loadingScope != null || contentLoading;

  return (
    <AdminV2Page className={cx('overview-shell', styles.shell)}>
      <header className={cx('overview-header', styles.header)}>
        <div className={styles.headerCopy}>
          <h1 className={styles.title}>Tổng quan <span className={cx('accent', styles.accent)}>Quản trị</span></h1>
          <p className={cx('ov-subtitle', styles.subtitle)}>Sức khỏe vận hành + hoạt động nội dung của toàn hệ thống.</p>
        </div>
        <div className={cx('ov-controls', styles.controls)}>
          <div className={cx('db-field', styles.windowField)}>
            <label className={styles.windowLabel} htmlFor="db-window">Cửa sổ</label>
            <select
              id="db-window"
              className={styles.select}
              value={windowDays}
              onChange={(event) => setWindowDays(Number(event.target.value) as WindowDays)}
            >
              <option value={7}>7 ngày</option>
              <option value={30}>30 ngày</option>
              <option value={90}>90 ngày</option>
            </select>
          </div>
          <button className={cx('db-refresh', styles.refreshBtn)} type="button" disabled={anyLoading} onClick={() => loadAll('all')}>
            ↻ Tải lại
          </button>
          <span data-testid="last-refresh" className={cx('ov-refresh-label', styles.refreshLabel)} aria-live="polite">
            {formatRelative(lastContentAt.current, clock)}
          </span>
        </div>
      </header>

      {opsError && <div className={cx('db-banner', styles.banner)} role="alert">{opsError}</div>}

      <section className={cx('db-block', styles.block)} aria-labelledby="attention-title">
        <h2 className={cx('db-section-title', styles.sectionTitle)} id="attention-title">Cần chú ý</h2>
        <div className={cx('db-attention', styles.attentionGrid)}>
          <Link className={cx('db-attn-card', styles.attnCard)} href="/admin/error-logs">
            <span className={cx('db-attn-card__count', styles.attnCount)}>{formatInteger(ops?.attention?.errorsUndismissed)}</span>
            <span className={cx('db-attn-card__body', styles.attnBody)}>
              <span className={cx('db-attn-card__label', styles.attnLabel)}>Lỗi chưa xử lý</span>
              <span className={cx('db-attn-card__sub', styles.attnSub)}>lỗi hệ thống chưa xem</span>
            </span>
          </Link>
          <Backend5xxCard backend5xx={backend5xx} href="/admin/error-logs?source=backend&level=error" />
          <Link className={cx('db-attn-card', styles.attnCard)} href="/admin/writing/instructor-queue">
            <span className={cx('db-attn-card__count', styles.attnCount)}>{formatInteger(ops?.attention?.writingPending)}</span>
            <span className={cx('db-attn-card__body', styles.attnBody)}>
              <span className={cx('db-attn-card__label', styles.attnLabel)}>Bài cần duyệt/trả</span>
              <span className={cx('db-attn-card__sub', styles.attnSub)}>Hàng chờ giáo viên</span>
            </span>
          </Link>
        </div>
      </section>

      <div className={cx('ov-tabs', styles.tabs)} role="tablist" aria-label="Chế độ xem">
        {(['ops', 'content'] as Pane[]).map((key) => {
          const selected = pane === key;
          return (
            <button
              key={key}
              type="button"
              id={`tab-${key}`}
              className={cx(`ov-tab${selected ? ' is-active' : ''}`, styles.tab)}
              role="tab"
              aria-selected={selected}
              aria-controls={`pane-${key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setPane(key)}
              onKeyDown={(event) => moveTabFocus(event, ['ops', 'content'], pane, setPane, 'tab-')}
            >
              {key === 'ops' ? 'Vận hành' : 'Nội dung'}
            </button>
          );
        })}
      </div>

      <section
        className={cx('ov-pane', styles.pane)}
        id="pane-ops"
        role="tabpanel"
        aria-labelledby="tab-ops"
        hidden={pane !== 'ops'}
      >
        <section className={cx('db-grid', styles.metricGrid)} aria-label="Số liệu vận hành">
          <MetricCard label="Tổng người dùng" scope="toàn thời gian" value={formatInteger(ops?.totalUsers)} href="/admin/users" loading={loadingScope === 'all'} />
          <MetricCard label="Mã đã kích hoạt" scope="toàn thời gian" value={formatInteger(ops?.activeCodes)} href="/admin/activation-codes" loading={loadingScope === 'all'} />
          <MetricCard
            label={`Người xem (${ops?.visitors?.windowDays ?? windowDays} ngày)`}
            value={formatInteger(ops?.visitors?.count)}
            href="/admin/foot-traffic"
            series={trends?.visitors || []}
            loading={loadingScope != null}
            seriesLoading={trendsLoading}
          >
            <div className={cx('db-card__split', styles.metricSplit)}>
              {ops?.visitors?.authenticated == null && ops?.visitors?.anonymous == null
                ? ''
                : `${formatInteger(ops?.visitors?.authenticated)} đăng nhập · ${formatInteger(ops?.visitors?.anonymous)} lượt ẩn danh`}
            </div>
          </MetricCard>
          <MetricCard label="Bài practice đã hoàn thành" scope="toàn thời gian" value={formatInteger(ops?.totalPractices)} href="/admin/usage" series={trends?.practices || []} loading={loadingScope === 'all'} seriesLoading={trendsLoading} />
          <MetricCard label="Phút chấm" scope="tích lũy" value={formatInteger(ops?.gradingMinutes)} unit="phút" href="/admin/usage" loading={loadingScope === 'all'} />
          <MetricCard label={`Token đã gọi (${ops?.tokens?.windowDays ?? windowDays} ngày)`} value={formatTokens(ops?.tokens?.count)} href={`/admin/system/ai-usage?days=${windowDays}`} series={trends?.tokens || []} loading={loadingScope != null} seriesLoading={trendsLoading} />
        </section>

        <section className={cx(`db-trends${trendsLoading ? ' is-loading' : ''}`, styles.trends)} aria-label="Xu hướng theo ngày" aria-busy={trendsLoading || undefined}>
          <div className={cx('db-trends__head', styles.trendsHead)}>
            <h2 className={cx('db-trends__title', styles.trendsTitle)}>Xu hướng theo ngày</h2>
            <div className={cx('db-trends__tabs', styles.trendTabs)} role="tablist" aria-label="Chỉ số xu hướng">
              {(['practices', 'visitors', 'tokens'] as SeriesKey[]).map((key) => {
                const selected = seriesKey === key;
                const labels = { practices: 'Practice', visitors: 'Người xem', tokens: 'Token' };
                return (
                  <button
                    key={key}
                    type="button"
                    id={`trend-tab-${key}`}
                    className={cx(`db-trend-tab${selected ? ' is-active' : ''}`, styles.trendTab)}
                    role="tab"
                    aria-selected={selected}
                    aria-controls="trend-panel"
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setSeriesKey(key)}
                    onKeyDown={(event) => moveTabFocus(
                      event,
                      ['practices', 'visitors', 'tokens'],
                      seriesKey,
                      setSeriesKey,
                      'trend-tab-',
                    )}
                  >
                    {labels[key]}
                  </button>
                );
              })}
            </div>
          </div>
          <div
            className={cx('db-trends__chart', styles.trendsChart)}
            id="trend-panel"
            role="tabpanel"
            aria-labelledby={`trend-tab-${seriesKey}`}
          >
            <AreaChart values={series} label={`Xu hướng ${seriesKey} trong ${windowDays} ngày`} />
          </div>
        </section>
        <p className={cx('db-foot', styles.foot)}>{ops?.computedAt ? `Cập nhật lúc ${formatComputedAt(ops.computedAt)}` : ''}</p>
      </section>

      <section
        className={cx('ov-pane', styles.pane)}
        id="pane-content"
        role="tabpanel"
        aria-labelledby="tab-content"
        hidden={pane !== 'content'}
      >
        {failedTiles.length > 0 && (
          <div className={cx('ov-partial-banner', styles.partialBanner)} role="status" data-testid="partial-failures">
            {PARTIAL_FAILURE_COPY.banner(failedTiles.join(', '))}
          </div>
        )}

        <section className={cx('stat-grid', styles.statGrid)} aria-label="Số liệu học viên" aria-busy={contentLoading || undefined}>
          <div className={cx('stat-tile', styles.statTile)}>
            <span className={cx('label', styles.statTileLabel)}>Tổng học viên</span>
            <span className={cx('value', styles.statTileValue)}>{failed('students.total') ? <Unavailable /> : formatInteger(students.total)}</span>
            <span className={cx('delta', styles.statTileDelta)}>{failed('students.active_30d') ? <Unavailable /> : finiteNumber(students.active_30d) == null ? '—' : `${formatInteger(students.active_30d)} hoạt động trong 30 ngày`}</span>
          </div>
          <div className={cx('stat-tile', styles.statTile)}>
            <span className={cx('label', styles.statTileLabel)}>Đang hoạt động (7 ngày)</span>
            <span className={cx('value', styles.statTileValue)}>{failed('students.active_7d') ? <Unavailable /> : formatInteger(students.active_7d)}</span>
            <span className={cx('delta', styles.statTileDelta)}>{failed('students.active_30d') ? <Unavailable /> : finiteNumber(students.active_30d) == null ? '—' : `${formatInteger(students.active_30d)} trong 30 ngày`}</span>
          </div>
          <Link className={cx(`stat-tile is-clickable${!failed('errors.undismissed') && Number(errors.undismissed || 0) > 0 ? ' is-warning' : ''}`, styles.statTile)} href="/admin/error-logs">
            <span className={cx('label', styles.statTileLabel)}>Lỗi chưa xử lý</span>
            <span className={cx('value', styles.statTileValue)}>{failed('errors.undismissed') ? <Unavailable /> : formatInteger(errors.undismissed)}</span>
            <span className={cx('delta', styles.statTileDelta)}>{failed('errors.last_24h') ? <Unavailable /> : finiteNumber(errors.last_24h) == null ? '—' : `${formatInteger(errors.last_24h)} trong 24h qua`}</span>
          </Link>
          <Link className={cx('stat-tile is-clickable', styles.statTile)} href="/admin/activation-codes">
            <span className={cx('label', styles.statTileLabel)}>Mã đang dùng</span>
            <span className={cx('value', styles.statTileValue)}>{failed('access_codes.active') ? <Unavailable /> : formatInteger(accessCodes.active)}</span>
            <span className={cx('delta', styles.statTileDelta)}>{failed('access_codes.active') ? <Unavailable /> : <>Đại trà {formatInteger(codeMix.mass || 0)} · Trực tiếp {formatInteger(codeMix.direct || 0)} · NV {formatInteger(codeMix.staff || 0)}</>}</span>
          </Link>
        </section>

        <div>
          <h2 className={cx('ov-section-title', styles.sectionTitle)}>Hoạt động theo kỹ năng</h2>
          <section className={cx('skill-grid', styles.skillGrid)} aria-label="Tóm tắt theo kỹ năng">
            <SkillCard name="speaking">
              <SkillStat label="7 ngày" value={skills.speaking?.sessions_7d} unavailable={failed('speaking.sessions_7d')} />
              <SkillStat label="Tổng" value={skills.speaking?.sessions_total} unavailable={failed('speaking.sessions_total')} />
              <SkillStat label="Band TB" value={finiteNumber(skills.speaking?.avg_band_7d) == null ? '—' : Number(skills.speaking.avg_band_7d).toFixed(1)} unavailable={failed('speaking.avg_band_7d')} />
            </SkillCard>
            <SkillCard name="writing">
              <SkillStat label="7 ngày" value={skills.writing?.essays_7d} unavailable={failed('writing.essays_7d')} />
              <SkillStat label="Tổng" value={skills.writing?.essays_total} unavailable={failed('writing.essays_total')} />
              <SkillStat label="Chưa trả kết quả" value={skills.writing?.feedback_pending} unavailable={failed('writing.feedback_pending')} />
            </SkillCard>
            <SkillCard name="reading">
              <SkillStat label="7 ngày" value={skills.reading?.attempts_7d} unavailable={failed('reading.attempts_7d')} />
              <SkillStat label="Tổng" value={skills.reading?.attempts_total} unavailable={failed('reading.attempts_total')} />
              <SkillStat label="Đúng TB" value={skills.reading?.avg_score_7d} format={(value) => `${Math.round(value * 100)}%`} unavailable={failed('reading.avg_score_7d')} />
            </SkillCard>
            <SkillCard name="listening">
              <SkillStat label="7 ngày" value={skills.listening?.attempts_7d} unavailable={failed('listening.attempts_7d')} />
              <SkillStat label="Tổng" value={skills.listening?.attempts_total} unavailable={failed('listening.attempts_total')} />
              <SkillStat label="Đúng TB" value={skills.listening?.avg_score_7d} format={(value) => `${Math.round(value * 100)}%`} unavailable={failed('listening.avg_score_7d')} />
              <SkillStat label="Chép ch.tả 7d" value={skills.listening?.dictation_7d} unavailable={failed('listening.dictation_7d')} />
            </SkillCard>
            <SkillCard name="vocab">
              <SkillStat label="Đang học" value={skills.vocab?.due_review_today} unavailable={failed('vocab.due_review_today')} />
              <SkillStat label="Tổng" value={skills.vocab?.words_total} unavailable={failed('vocab.words_total')} />
            </SkillCard>
            <SkillCard name="grammar"><SkillStat label="Đề xuất 7d" value={skills.grammar?.articles_viewed_7d} unavailable={failed('grammar.articles_viewed_7d')} /></SkillCard>
            <Link href="/admin/mock-tests" className={cx('admin-hub-card', styles.skillCard)}>
              <h3>Thi thử (Mock Test) — 4 kỹ năng</h3>
              <div className={cx('skill-stats', styles.skillStats)}><div><span className={cx('stat-label', styles.statLabel)}>Quản lý đề · phòng thi trực tiếp · duyệt bài · chấm Writing — trong một khu</span></div></div>
              <div className={cx('meta', styles.skillMeta)}><span className={cx('adm-status-pill is-live', styles.statusPill)}>LIVE</span></div>
            </Link>
          </section>
        </div>

        <div>
          <h2 className={cx('ov-section-title', styles.sectionTitle)}>Hoạt động gần đây</h2>
          <div className={cx('activity-feed', styles.activityFeed)} aria-busy={contentLoading || undefined}>
            {contentLoading && !overview
              ? <div className={cx('activity-loading', styles.activityLoading)} role="status">Đang tải…</div>
              : <ActivityFeed data={overview?.recentActivity || []} error={overviewError} unavailable={failed('activity')} />}
          </div>
        </div>

        <div>
          <h2 className={cx('ov-section-title', styles.sectionTitle)}>Truy cập + Hệ thống</h2>
          <div className={cx('placeholder-row', styles.quickRow)}>
            <Link href="/admin/students">Học viên</Link>
            <Link href="/admin/users">Tất cả người dùng</Link>
            <Link href="/admin/system">Hệ thống</Link>
            <Link href="/admin/dashboard/reading-attempts">Reading — Lượt làm bài</Link>
            <Link href="/admin/classes">Lớp &amp; Học viên</Link>
            <Link href="/admin/usage">Hoạt động người dùng</Link>
            {/* ADMINIA-0074 FR-074: the model table lives on its own page now. */}
            <Link href="/admin/ai-models">AI và mô hình</Link>
            <Link href="/admin/qa-tools">Công cụ QA</Link>
          </div>
        </div>
      </section>
    </AdminV2Page>
  );
}
