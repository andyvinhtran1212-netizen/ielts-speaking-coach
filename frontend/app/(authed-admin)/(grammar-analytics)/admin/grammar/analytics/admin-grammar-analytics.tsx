'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  Notice,
  PageState,
  StatCard,
  StatCardGrid,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  formatGrammarAnalyticsMetric,
  grammarAnalyticsArticleHref,
  normalizeGrammarAnalyticsDays,
  normalizeGrammarAnalyticsPayload,
} from '@/lib/admin-grammar-analytics-model.mjs';

import styles from './admin-grammar-analytics.module.css';

type Status = 'complete' | 'unavailable';
type Row = { slug: string; title: string; category: string; count: number };
type Payload = {
  days: number;
  articlesTotal: number;
  viewsTotal: number | null;
  activeRecordsRecent: number | null;
  savesTotal: number | null;
  zeroViewTotal: number | null;
  topViewed: Row[] | null;
  topSaved: Row[] | null;
  zeroViewArticles: Row[] | null;
  status: { views: Status; recentActivity: Status; saves: Status };
};

function messageOf(value: unknown) {
  return value instanceof Error ? value.message : String(value || 'Không đọc được dữ liệu.');
}

function Metric({
  label,
  value,
  hint,
  warning = false,
}: {
  label: string;
  value: number | null;
  hint: string;
  warning?: boolean;
}) {
  return (
    <StatCard
      label={label}
      value={formatGrammarAnalyticsMetric(value)}
      context={hint}
      className={warning ? styles.metricWarning : undefined}
    />
  );
}

function Ranking({
  id,
  eyebrow,
  title,
  rows,
  metric,
  unavailable,
}: {
  id: string;
  eyebrow: string;
  title: string;
  rows: Row[] | null;
  metric: string;
  unavailable: boolean;
}) {
  return (
    <AdminV2Section
      id={id}
      eyebrow={eyebrow}
      title={title}
      aside={<span className={adminV2Styles.muted}>{unavailable ? 'Nguồn không khả dụng' : `${rows?.length || 0} kết quả`}</span>}
    >
      {unavailable ? (
        <div className={cx(styles.emptyBox, styles.emptyUnavailable)}>
          <strong>Chưa thể đọc nguồn dữ liệu này</strong>
          <span>Dấu — không có nghĩa là 0. Thử tải lại hoặc kiểm tra backend logs.</span>
        </div>
      ) : rows?.length ? (
        <div className={cx('gax-table-wrap', adminV2Styles.tableWrap)} role="region" aria-label={title} tabIndex={0}>
          <table className={adminV2Styles.table}>
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Article</th>
                <th scope="col">Category</th>
                <th scope="col" className={styles.numCell}>{metric}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={row.slug}>
                  <td data-label="#" className={styles.rankCell}>{index + 1}</td>
                  <td data-label="Article">
                    <a
                      className={styles.articleLink}
                      href={grammarAnalyticsArticleHref(row)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <strong>{row.title}</strong>
                      <code className={adminV2Styles.code}>{row.slug}</code>
                    </a>
                  </td>
                  <td data-label="Category">
                    <span className={adminV2Styles.pill}>{row.category || '—'}</span>
                  </td>
                  <td data-label={metric} className={styles.numCell}>
                    {formatGrammarAnalyticsMetric(row.count)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className={styles.emptyBox}>
          <strong>Chưa có dữ liệu</strong>
          <span>Nguồn đã tải thành công nhưng chưa ghi nhận tương tác.</span>
        </div>
      )}
    </AdminV2Section>
  );
}

export function AdminGrammarAnalytics() {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const days = normalizeGrammarAnalyticsDays(params?.get('days'));
  const [snapshot, setSnapshot] = useState<{ key: string; value: Payload } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);
  const key = `${profile.id}:${days}`;
  const payload = snapshot?.key === key ? snapshot.value : null;

  const load = useCallback(async (nextDays = days) => {
    const requestId = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const normalized = normalizeGrammarAnalyticsPayload(
        await window.api.get<unknown>(`/admin/grammar/analytics?days=${nextDays}`),
      ) as Payload | null;
      if (!normalized || normalized.days !== nextDays) {
        throw new Error('Phản hồi Analytics không đúng contract.');
      }
      if (requestId === sequence.current) {
        setSnapshot({ key: `${profile.id}:${nextDays}`, value: normalized });
      }
    } catch (caught) {
      if (requestId === sequence.current) setError(messageOf(caught));
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, [days, profile.id]);

  useEffect(() => {
    void load(days);
    return () => { sequence.current += 1; };
  }, [days, load]);

  const chooseDays = (nextDays: number) => {
    const url = new URL(window.location.href);
    url.searchParams.set('days', String(nextDays));
    setLoading(true);
    router.replace(`${url.pathname}${url.search}`, { scroll: false });
  };

  const degraded = payload && Object.values(payload.status).some((value) => value === 'unavailable');

  return (
    <AdminV2Page className="gax-shell">
      <AdminV2Header
        eyebrow="Grammar · Tín hiệu sử dụng"
        title="Thống kê sử dụng"
        subtitle="Đọc số liệu tương tác canonical mà không biến lỗi truy vấn thành số 0."
        actions={(
          <>
            <a className={adminV2Styles.actionLink} href="/admin/grammar">← Grammar workspace</a>
            <Button variant="secondary" onClick={() => void load()} disabled={loading}>
              {loading ? 'Đang làm mới…' : 'Làm mới'}
            </Button>
          </>
        )}
      />

      <section className={styles.window} aria-label="Cửa sổ hoạt động">
        <div className={styles.windowInfo}>
          <span className={cx('adm-status-pill', 'is-readonly', adminV2Styles.pill)}>Chỉ đọc</span>
          <p>
            <strong>Hoạt động gần đây</strong>
            <small>Đếm record học viên–article có lần xem cuối trong cửa sổ; không phải số lượt xem phát sinh theo ngày.</small>
          </p>
        </div>
        <label className={styles.windowControl}>
          Cửa sổ
          <select value={days} onChange={(event) => chooseDays(Number(event.target.value))}>
            <option value="7">7 ngày</option>
            <option value="14">14 ngày</option>
            <option value="30">30 ngày</option>
            <option value="90">90 ngày</option>
          </select>
        </label>
      </section>

      {error ? (
        <Notice
          kind="error"
          title={payload ? 'Không thể làm mới — đang giữ snapshot trước đó.' : 'Không tải được Analytics.'}
          action={(
            <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
              Thử lại
            </Button>
          )}
        >
          {error}
        </Notice>
      ) : null}

      {loading && !payload ? (
        <PageState kind="loading" title="Đang tổng hợp views, saves và content gaps…" />
      ) : null}

      {degraded ? (
        <Notice kind="warning" live="status" title="Một phần analytics không khả dụng.">
          {payload.status.views === 'unavailable' ? 'Views và content gaps đang là —. ' : ''}
          {payload.status.recentActivity === 'unavailable' ? 'Hoạt động gần đây đang là —. ' : ''}
          {payload.status.saves === 'unavailable' ? 'Saves đang là —. ' : ''}
        </Notice>
      ) : null}

      {payload ? (
        <>
          <section aria-label="Số liệu Grammar chính">
            <StatCardGrid className={styles.metrics}>
              <Metric label="Articles đã phát hành" value={payload.articlesTotal} hint="Nguồn Markdown canonical" />
              <Metric label="Tổng lượt xem" value={payload.viewsTotal} hint="Cộng dồn view_count" />
              <Metric label={`Record hoạt động · ${payload.days} ngày`} value={payload.activeRecordsRecent} hint="Học viên × article" />
              <Metric label="Tổng lượt lưu" value={payload.savesTotal} hint="Saved records hiện tại" />
              <Metric
                label="Articles chưa có view"
                value={payload.zeroViewTotal}
                hint={`Trong ${payload.articlesTotal} articles`}
                warning={Boolean(payload.zeroViewTotal)}
              />
            </StatCardGrid>
          </section>

          <div className={styles.rankings}>
            <Ranking
              id="gax-top-views"
              eyebrow="Mức độ khám phá"
              title="Top articles theo views"
              rows={payload.topViewed}
              metric="Views"
              unavailable={payload.status.views === 'unavailable'}
            />
            <Ranking
              id="gax-top-saves"
              eyebrow="Ý định quay lại"
              title="Top articles được lưu"
              rows={payload.topSaved}
              metric="Saves"
              unavailable={payload.status.saves === 'unavailable'}
            />
          </div>

          <Ranking
            id="gax-zero-views"
            eyebrow="Content gap signal · tối đa 30"
            title="Articles chưa ghi nhận view"
            rows={payload.zeroViewArticles}
            metric="Views"
            unavailable={payload.status.views === 'unavailable'}
          />
        </>
      ) : null}
    </AdminV2Page>
  );
}
