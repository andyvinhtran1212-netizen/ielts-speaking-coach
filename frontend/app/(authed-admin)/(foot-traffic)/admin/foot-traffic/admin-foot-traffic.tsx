'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page, AdminV2Section, Button, Notice } from '@/components/admin/v2';
import {
  dateInputToIso,
  defaultTrafficDates,
  formatTrafficCount,
  formatTrafficDate,
  normalizeFootTrafficPayload,
} from '@/lib/admin-foot-traffic-model.mjs';

import styles from './admin-foot-traffic.module.css';
import type { FootTrafficPayload, TrafficDay } from './admin-foot-traffic-types';

function DailyChart({ rows, partial }: { rows: TrafficDay[]; partial: boolean }) {
  const max = Math.max(1, ...rows.map((row) => row.views));
  if (!rows.length) {
    return (
      <div className={styles.empty}>
        <strong>Chưa có lượt xem trong khoảng này</strong>
        <span>Thử mở rộng khoảng ngày hoặc bỏ lọc đường dẫn.</span>
      </div>
    );
  }
  return (
    <div
      className={`${styles.chart} aft-chart`}
      role="region"
      aria-label={`Biểu đồ lượt xem theo ngày UTC${partial ? ', số liệu chưa đầy đủ' : ''}`}
      tabIndex={0}
    >
      {rows.map((row) => (
        <div className={`${styles.bar} aft-bar`} key={row.date} aria-hidden="true">
          <span className={styles.barValue} title={formatTrafficCount(row.views, partial)}>
            {formatTrafficCount(row.views, partial)}
          </span>
          <div className={styles.barTrack}>
            <span style={{ height: `${Math.max(3, Math.round((row.views / max) * 100))}%` }} />
          </div>
          <time dateTime={row.date}>{row.date.slice(5)}</time>
        </div>
      ))}
      <table className={`${styles.srTable} aft-sr-table`}>
        <caption>Lượt xem theo ngày UTC</caption>
        <thead>
          <tr><th scope="col">Ngày</th><th scope="col">Lượt xem</th></tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.date}><td>{row.date}</td><td>{formatTrafficCount(row.views, partial)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AdminFootTraffic() {
  const profile = useAdminProfile();
  const searchParams = useSearchParams();
  const defaults = useMemo(() => defaultTrafficDates(), []);
  const urlFrom = searchParams?.get('from') || defaults.from;
  const urlTo = searchParams?.get('to') || defaults.to;
  const urlRoute = searchParams?.get('route') || '';
  const [from, setFrom] = useState(urlFrom);
  const [to, setTo] = useState(urlTo);
  const [routeFilter, setRouteFilter] = useState(urlRoute);
  const [snapshot, setSnapshot] = useState<{ key: string; value: FootTrafficPayload } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);

  const makeKey = (nextFrom: string, nextTo: string, nextRoute: string) => `${profile.id}:${nextFrom}:${nextTo}:${nextRoute.trim()}`;
  const currentKey = makeKey(urlFrom, urlTo, urlRoute);
  const payload = snapshot?.key === currentKey ? snapshot.value : null;

  const load = useCallback(async (nextFrom = urlFrom, nextTo = urlTo, nextRoute = urlRoute) => {
    const requestId = ++sequence.current;
    const fromIso = dateInputToIso(nextFrom);
    const toIso = dateInputToIso(nextTo, true);
    if (!fromIso || !toIso || fromIso > toIso || nextFrom > defaults.to) {
      setError('Khoảng ngày không hợp lệ. Ngày bắt đầu phải trước hoặc bằng ngày kết thúc và không được nằm trong tương lai.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ date_from: fromIso, date_to: toIso });
      if (nextRoute.trim()) params.set('route', nextRoute.trim());
      const normalized = normalizeFootTrafficPayload(await window.api.get<unknown>(`/admin/analytics/foot-traffic?${params}`));
      if (!normalized) throw new Error('invalid payload');
      if ((normalized.route || '') !== nextRoute.trim()
          || !normalized.dateFrom || Date.parse(normalized.dateFrom) !== Date.parse(fromIso)
          || !normalized.dateTo || Date.parse(normalized.dateTo) !== Date.parse(toIso)) {
        throw new Error('response scope mismatch');
      }
      if (requestId === sequence.current) setSnapshot({ key: makeKey(nextFrom, nextTo, nextRoute), value: normalized as FootTrafficPayload });
    } catch {
      if (requestId === sequence.current) setError('Không thể đọc dữ liệu lưu lượng từ máy chủ. Vui lòng thử lại.');
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, [defaults.to, profile.id, urlFrom, urlRoute, urlTo]);

  useEffect(() => {
    setFrom(urlFrom); setTo(urlTo); setRouteFilter(urlRoute);
    void load(urlFrom, urlTo, urlRoute);
    return () => { sequence.current += 1; };
  }, [load, urlFrom, urlTo, urlRoute]);

  const apply = () => {
    const fromIso = dateInputToIso(from);
    const toIso = dateInputToIso(to, true);
    if (!fromIso || !toIso || fromIso > toIso || from > defaults.to) {
      setError('Khoảng ngày không hợp lệ. Ngày bắt đầu phải trước hoặc bằng ngày kết thúc và không được nằm trong tương lai.');
      return;
    }
    const url = new URL(window.location.href);
    if (from === defaults.from) url.searchParams.delete('from'); else url.searchParams.set('from', from);
    if (to === defaults.to) url.searchParams.delete('to'); else url.searchParams.set('to', to);
    if (routeFilter.trim()) url.searchParams.set('route', routeFilter.trim()); else url.searchParams.delete('route');
    const target = `${url.pathname}${url.search}${url.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const targetKey = makeKey(from, to, routeFilter);
    if (target !== current) window.history.replaceState(null, '', target);
    if (targetKey === currentKey) void load(from, to, routeFilter);
    else setLoading(true);
  };

  const partial = payload?.status === 'partial';
  return (
    <AdminV2Page as="main" className={`${styles.shell} aft-shell`}>
      <AdminV2Header
        eyebrow="Vận hành · Phân tích"
        title="Lưu lượng truy cập"
        subtitle="Theo dõi lượt xem trang, khách đăng nhập và lưu lượng ẩn danh. Đây là số lượt xem trang theo sự kiện, không phải số phiên học."
        actions={
          <Button variant="secondary" size="sm" type="button" onClick={() => void load(urlFrom, urlTo, urlRoute)} disabled={loading}>
            {loading ? 'Đang làm mới…' : 'Làm mới'}
          </Button>
        }
      />

      <section className={styles.filters} aria-label="Bộ lọc lưu lượng">
        <label className={styles.filterField}>
          Từ ngày
          <input className={styles.input} aria-label="Từ ngày" type="date" max={defaults.to} value={from} onChange={(event) => setFrom(event.target.value)} />
        </label>
        <label className={styles.filterField}>
          Đến ngày
          <input className={styles.input} aria-label="Đến ngày" type="date" max={defaults.to} value={to} onChange={(event) => setTo(event.target.value)} />
        </label>
        <label className={`${styles.filterField} ${styles.routeFilter}`}>
          Đường dẫn
          <input className={styles.input} aria-label="Đường dẫn" value={routeFilter} onChange={(event) => setRouteFilter(event.target.value)} placeholder="Ví dụ /home" />
        </label>
        <Button variant="primary" size="sm" type="button" onClick={apply} disabled={loading}>Áp dụng</Button>
      </section>

      {error && (
        <Notice
          kind="error"
          title={payload ? 'Không thể làm mới — đang giữ số liệu trước đó.' : 'Không tải được lưu lượng.'}
          className={styles.notice}
          action={<Button variant="secondary" size="sm" type="button" onClick={apply} disabled={loading}>Thử lại</Button>}
        >
          {error}
        </Notice>
      )}
      {loading && !payload && <div className={styles.state} role="status">Đang tổng hợp lượt xem…</div>}
      {payload?.status === 'unavailable' && (
        <Notice kind="error" title="Số liệu hiện không khả dụng" className={styles.notice}>
          Nguồn thống kê không đọc được; dấu — không có nghĩa là 0 lượt xem.
        </Notice>
      )}

      {payload && payload.status !== 'unavailable' && <>
        {partial && (
          <Notice kind="warning" title="Số liệu chưa đầy đủ." live="status" className={styles.notice}>
            Khoảng này chạm giới hạn đọc hoặc gián đoạn giữa chừng. Các tổng được hiển thị với dấu ≥; hãy thu hẹp khoảng ngày.
          </Notice>
        )}
        {payload.malformedCount > 0 && (
          <Notice kind="warning" title="Một phần dữ liệu không hợp lệ đã bị loại." live="status" className={styles.notice}>
            {payload.malformedCount} điểm dữ liệu sai định dạng không được đưa vào biểu đồ hoặc bảng.
          </Notice>
        )}
        <section className={styles.summary} aria-label="Tổng quan lưu lượng">
          <div className={styles.summaryCard}><span>Tổng lượt xem</span><strong>{formatTrafficCount(payload.totalViews, partial)}</strong></div>
          <div className={styles.summaryCard}><span>Khách đăng nhập duy nhất</span><strong>{formatTrafficCount(payload.uniqueVisitors, partial)}</strong></div>
          <div className={styles.summaryCard}><span>Lượt ẩn danh</span><strong>{formatTrafficCount(payload.anonymousHits, partial)}</strong></div>
        </section>
        <p className={styles.context}>
          {payload.route ? <>Đang lọc chính xác <code className={styles.code}>{payload.route}</code> · </> : 'Toàn bộ đường dẫn · '}
          Dữ liệu UTC đến {formatTrafficDate(payload.effectiveTo)}
        </p>
        <AdminV2Section eyebrow="Xu hướng" title="Lượt xem theo ngày (UTC)" aside={<span className={styles.asideText}>{payload.daily.length} ngày có dữ liệu</span>}>
          <DailyChart rows={payload.daily} partial={partial} />
        </AdminV2Section>
        <AdminV2Section eyebrow="Xếp hạng" title="Trang xem nhiều nhất" aside={<span className={styles.asideText}>Tối đa 10 đường dẫn</span>}>
          {payload.topPages.length ? (
            <div className={styles.tableWrap} role="region" aria-label="Bảng trang xem nhiều nhất" tabIndex={0}>
              <table className={`${styles.table} aft-table`}>
                <thead>
                  <tr><th scope="col">Đường dẫn</th><th scope="col">Lượt xem</th><th scope="col">Tỷ trọng</th></tr>
                </thead>
                <tbody>
                  {payload.topPages.map((row) => (
                    <tr key={row.path}>
                      <td data-label="Đường dẫn"><code className={styles.code}>{row.path}</code></td>
                      <td data-label="Lượt xem" className={styles.numberCell}>{formatTrafficCount(row.views, partial)}</td>
                      <td data-label="Tỷ trọng">
                        <div className={styles.share}>
                          <span style={{ width: `${payload.totalViews ? Math.min(100, row.views / payload.totalViews * 100) : 0}%` }} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className={styles.empty}>
              <strong>Chưa có đường dẫn nào</strong>
              <span>Không có lượt xem trang phù hợp với bộ lọc hiện tại.</span>
            </div>
          )}
        </AdminV2Section>
      </>}
    </AdminV2Page>
  );
}
