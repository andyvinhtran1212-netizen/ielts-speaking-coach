'use client';

// SPK-PROGRESS-4W-1 (D-369): "4 tuần qua" card on the Speaking hub v2 —
// pronunciation, fluency (canonical session bands) and Part 2–3 pace over
// four rolling VN weeks from GET /api/speaking/progress-4w. A week without
// enough self-practice is a gap, never a 0; a load failure shows a retry.
import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import {
  PROGRESS_METRICS,
  chartGeometry,
  formatMetricValue,
  hasAnyTrend,
  metricSeries,
  metricSummaryText,
} from '@/lib/speaking-progress-4w.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './speaking-progress-4w-card.module.css';

export type Progress4wPayload = ApiGetJson<'/api/speaking/progress-4w'>;

type CardState =
  | { status: 'resolved'; accountId: string; payload: Progress4wPayload }
  | { status: 'error'; accountId: string };

const LEARNER_NOTE =
  'Chỉ tính bài tự luyện, không tính thi thử và bài giáo viên giao. '
  + 'Phát âm và độ trôi chảy là điểm AI ước lượng, thay đổi theo Part bạn luyện.';

const STAFF_NOTE =
  'Chỉ tính bài tự luyện, không tính thi thử và bài giáo viên giao. '
  + 'Phát âm và độ trôi chảy là điểm AI ước lượng, thay đổi theo Part học viên luyện.';

export type SpeakingProgress4wAudience = 'learner' | 'staff';

export function SpeakingProgress4wView({
  payload,
  audience = 'learner',
}: {
  payload: Progress4wPayload;
  audience?: SpeakingProgress4wAudience;
}) {
  const isStaff = audience === 'staff';
  const title = isStaff ? 'Speaking 4 tuần qua' : '4 tuần qua';
  const titleId = isStaff ? 'admin-speaking-progress-4w-title' : 'speaking-progress-4w-title';
  const note = isStaff ? STAFF_NOTE : LEARNER_NOTE;
  const weeks = Array.isArray(payload.weeks) ? payload.weeks : [];

  if (isStaff && payload.no_account === true) {
    return (
      <section
        aria-labelledby={titleId}
        className={styles.card}
        data-testid="speaking-progress-4w-no-account"
      >
        <div className={styles.header}>
          <h2 id={titleId} className={styles.title}>{title}</h2>
          <p className={styles.subtitle}>Phát âm, độ trôi chảy và tốc độ nói theo tuần</p>
        </div>
        <div className={styles.empty}>
          <p>Học viên chưa kích hoạt tài khoản.</p>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-labelledby={titleId}
      className={styles.card}
      data-testid="speaking-progress-4w-card"
    >
      <div className={styles.header}>
        <h2 id={titleId} className={styles.title}>{title}</h2>
        <p className={styles.subtitle}>Phát âm, độ trôi chảy và tốc độ nói theo tuần</p>
      </div>
      {hasAnyTrend(payload) ? (
        <>
          <ul className={styles.metrics}>
            {PROGRESS_METRICS.map((metric) => {
              const series = metricSeries(payload, metric.key);
              const summary = metricSummaryText(metric.kind, series);
              const geometry = chartGeometry(series, { minSpan: metric.kind === 'band' ? 1 : 20 });
              return (
                <li className={styles.metric} data-metric={metric.key} key={metric.key}>
                  <span className={styles.metricLabel}>{metric.label}</span>
                  {summary ? (
                    <>
                      <svg
                        className={styles.chart}
                        viewBox={`0 0 ${geometry.width} ${geometry.height}`}
                        preserveAspectRatio="xMinYMid meet"
                        aria-hidden="true"
                        focusable="false"
                      >
                        {geometry.segments.map((segment, index) => (
                          <polyline
                            key={index}
                            className={styles.line}
                            points={segment.map((p) => `${p.x},${p.y}`).join(' ')}
                          />
                        ))}
                        {geometry.points.map((point, index) => (point ? (
                          <circle key={index} className={styles.dot} cx={point.x} cy={point.y} r={3} />
                        ) : (
                          <circle
                            key={index}
                            className={styles.gap}
                            cx={geometry.xs[index]}
                            cy={geometry.height / 2}
                            r={2.5}
                          />
                        )))}
                      </svg>
                      <span className={styles.summary}>{summary}</span>
                    </>
                  ) : (
                    <span className={styles.notEnough}>
                      {metric.kind === 'wpm' ? 'Chưa đủ bài (tính Part 2–3)' : 'Chưa đủ bài'}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          <div className={styles.srOnly}>
            <table>
              <caption>Tiến bộ Speaking 4 tuần qua</caption>
              <thead>
                <tr>
                  <th scope="col">Tuần</th>
                  {PROGRESS_METRICS.map((metric) => <th scope="col" key={metric.key}>{metric.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {weeks.map((week) => (
                  <tr key={week.start}>
                    <th scope="row">{week.label}</th>
                    {PROGRESS_METRICS.map((metric) => (
                      <td key={metric.key}>
                        {formatMetricValue(metric.kind, typeof week[metric.key] === 'number' ? week[metric.key] as number : null)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <div className={styles.empty}>
          <p>Cần ít nhất 2 tuần có điểm phát âm, trôi chảy hoặc tốc độ nói để thấy xu hướng.</p>
          {isStaff ? null : <a className={styles.practiceLink} href="#catalog">Luyện Speaking</a>}
        </div>
      )}
      <p className={styles.note}>{note}</p>
    </section>
  );
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  return Boolean(error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError');
}

export function SpeakingProgress4wCard() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const [cardState, setCardState] = useState<CardState | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!accountId) return undefined;
    const controller = new AbortController();
    let disposed = false;

    void (async () => {
      try {
        const ready = await whenGlobalReady(
          () => Boolean(window.api?.getWith),
          'window.api (speaking progress 4w)',
          { signal: controller.signal },
        );
        if (disposed || controller.signal.aborted) return;
        // A readiness timeout is a failure, not a cancellation: show the
        // retry state instead of leaving the learner with no card.
        if (!ready) {
          setCardState({ status: 'error', accountId });
          return;
        }
        const payload = await getBrowserJson(
          '/api/speaking/progress-4w',
          undefined,
          controller.signal,
          {
            noRedirect: true,
            // Never label another account's progress with this account: the
            // transport's session can switch before React's auth state does.
            assertSessionOwner: (sessionOwner) => {
              if (!sessionOwner || sessionOwner !== accountId) {
                throw new Error('session owner mismatch');
              }
            },
          },
        );
        if (!disposed && !controller.signal.aborted && payload) {
          setCardState({ status: 'resolved', accountId, payload });
        }
      } catch (error) {
        if (disposed || controller.signal.aborted || isAbortError(error)) return;
        setCardState({ status: 'error', accountId });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [accountId, retryCount]);

  if (!accountId || !cardState || cardState.accountId !== accountId) return null;

  if (cardState.status === 'error') {
    return (
      <section
        aria-labelledby="speaking-progress-4w-title"
        className={styles.card}
        data-testid="speaking-progress-4w-error"
        role="alert"
      >
        <div className={styles.errorRow}>
          <div>
            <h2 id="speaking-progress-4w-title" className={styles.title}>4 tuần qua</h2>
            <p className={styles.errorText}>Không tải được tiến bộ Speaking. Vui lòng thử lại.</p>
          </div>
          <button
            type="button"
            className={styles.retryButton}
            onClick={() => {
              setCardState(null);
              setRetryCount((count) => count + 1);
            }}
          >
            Thử lại
          </button>
        </div>
      </section>
    );
  }

  const { payload } = cardState;
  return <SpeakingProgress4wView payload={payload} audience="learner" />;
}
