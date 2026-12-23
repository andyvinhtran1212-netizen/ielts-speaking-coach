'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page, AdminV2Section, Button, Notice } from '@/components/admin/v2';
import { coverageMessage, formatCount, formatUsd, normalizeAiUsagePayload, serviceLabel, serviceRows } from '@/lib/admin-ai-usage-model.mjs';
import styles from './admin-ai-usage.module.css';
import type { AiUsagePayload, UserUsage } from './admin-ai-usage-types';

const PERIODS = [['1', 'Hôm nay'], ['7', '7 ngày'], ['30', '30 ngày'], ['90', '90 ngày'], ['all', 'Tất cả']] as const;

function messageOf(value: unknown) { return value instanceof Error ? value.message : String(value || 'lỗi không xác định'); }
function userLabel(row: UserUsage) { return row.displayName || row.email || row.userId; }

export function AdminAiUsage() {
  const profile = useAdminProfile();
  const searchParams = useSearchParams();
  const requestedDays = searchParams?.get('days') ?? '7';
  const initialDays = PERIODS.some(([value]) => value === requestedDays) ? requestedDays : '7';
  const [days, setDays] = useState(initialDays);
  const [payload, setPayload] = useState<AiUsagePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);

  const load = useCallback(async (period: string) => {
    const requestId = ++sequence.current;
    setLoading(true); setError(null);
    try {
      const path = `/admin/ai-usage${period === 'all' ? '' : `?days=${encodeURIComponent(period)}`}`;
      const normalized = normalizeAiUsagePayload(await window.api.get<unknown>(path)) as AiUsagePayload | null;
      if (!normalized) throw new Error('Dữ liệu chi phí AI không đúng định dạng.');
      if (requestId === sequence.current) setPayload(normalized);
    } catch (caught) {
      if (requestId === sequence.current) setError(messageOf(caught));
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setPayload(null);
    void load(days);
    return () => { sequence.current += 1; };
  }, [profile.id, days, load]);

  const changeDays = (next: string) => {
    setDays(next);
    const url = new URL(window.location.href);
    url.searchParams.set('days', next);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  return (
    <AdminV2Page as="main" className={`${styles.shell} aiun-shell`}>
      <AdminV2Header
        backHref="/admin/system"
        backLabel="← Hệ thống"
        eyebrow="Vận hành · Chi phí"
        title="Chi phí AI"
        subtitle="Ước tính từ log sử dụng đã lưu; không phải hoá đơn của nhà cung cấp."
        actions={
          <div className={styles.controls}>
            <label className={styles.periodField}>
              Khoảng thời gian
              <select className={styles.select} value={days} onChange={(event) => changeDays(event.target.value)} disabled={loading}>
                {PERIODS.map(([value, label]) => <option key={label} value={value}>{label}</option>)}
              </select>
            </label>
            <Button variant="secondary" size="sm" type="button" disabled={loading} onClick={() => void load(days)}>
              {loading ? 'Đang tải…' : 'Làm mới'}
            </Button>
          </div>
        }
      />

      {error && (
        <Notice
          kind="error"
          title={payload ? 'Không thể làm mới — đang giữ dữ liệu cũ.' : 'Không tải được chi phí AI.'}
          className={styles.notice}
          action={
            <Button variant="secondary" size="sm" type="button" disabled={loading} onClick={() => void load(days)}>
              Thử lại
            </Button>
          }
        >
          <span className={styles.errorDetail}>{error}</span>
        </Notice>
      )}
      {loading && !payload && <div className={styles.state} role="status">Đang tổng hợp chi phí AI…</div>}
      {payload && <>
        <div className={styles.banners}>
          <Notice kind={payload.meta.truncated || payload.meta.totalMatchingRows == null ? 'warning' : 'info'} live="status" className={styles.notice}>
            {coverageMessage(payload.meta)}
          </Notice>
          {payload.meta.ledgerSchemaLegacy && (
            <Notice kind="warning" live="status" className={styles.notice}>
              Sổ ghi đang chạy cấu trúc tương thích cũ; cần áp dụng migration 284 để có đầy đủ trạng thái, tính năng và chống trùng.
            </Notice>
          )}
          {payload.meta.writingSourceTruncated && (
            <Notice kind="warning" live="status" className={styles.notice}>
              Nguồn Writing lịch sử đã chạm giới hạn {formatCount(payload.meta.writingSourceReturnedRows)} / {formatCount(payload.meta.writingSourceTotalRows)} dòng; tổng chi phí có thể chưa đầy đủ.
            </Notice>
          )}
          {payload.meta.writingLookupFailed && (
            <Notice kind="warning" live="status" className={styles.notice}>
              Không đọc được log Writing lịch sử; tổng chi phí hiện tại có thể thiếu các lượt chấm trước khi sổ ghi mới được bật.
            </Notice>
          )}
          {(payload.meta.supplementalWritingRows ?? 0) > 0 && (
            <Notice kind="info" live="status" className={styles.notice}>
              Đã bổ sung {formatCount(payload.meta.supplementalWritingRows)} lượt chấm Writing cũ từ dữ liệu phản hồi; không thay đổi dữ liệu gốc.
            </Notice>
          )}
          {(payload.overall.unpricedCalls ?? 0) > 0 && (
            <Notice kind="warning" live="status" className={styles.notice}>
              {formatCount(payload.overall.unpricedCalls)} lượt gọi chưa có đơn giá USD trong bảng giá; tổng tiền bên dưới chưa bao gồm các lượt này.
            </Notice>
          )}
          {(payload.overall.legacyRepricedCalls ?? 0) > 0 && (
            <Notice kind="info" live="status" className={styles.notice}>
              {formatCount(payload.overall.legacyRepricedCalls)} nhật ký cũ đã được tính lại bằng bảng giá theo mô hình; dữ liệu gốc không bị sửa.
            </Notice>
          )}
          {payload.malformedCount > 0 && (
            <Notice kind="warning" live="status" className={styles.notice}>
              {payload.malformedCount} mục dịch vụ hoặc người dùng sai định dạng đã bị loại.
            </Notice>
          )}
        </div>
        <section className={styles.summary} aria-label="Tổng quan chi phí AI">
          <div className={styles.summaryCard}><span>Chi phí ước tính</span><strong>{formatUsd(payload.overall.cost)}</strong></div>
          <div className={styles.summaryCard}><span>Lượt gọi</span><strong>{formatCount(payload.overall.calls)}</strong></div>
          <div className={styles.summaryCard}><span>Người dùng / nguồn</span><strong>{formatCount(payload.users.length)}</strong></div>
        </section>
        <AdminV2Section eyebrow="Theo dịch vụ" title="Phân bổ chi phí">
          <div className={styles.services}>
            {serviceRows(payload.overall.services).map(([name, usage]) => (
              <article key={name} className={styles.serviceCard}>
                <span>{serviceLabel(name)}</span>
                <strong>{formatUsd(usage.cost)}</strong>
                <small>{formatCount(usage.calls)} lượt gọi</small>
              </article>
            ))}
          </div>
        </AdminV2Section>
        <AdminV2Section eyebrow="Theo tài khoản" title="Người dùng phát sinh chi phí" aside={<span className={styles.countBadge}>{payload.users.length}</span>}>
          {payload.users.length ? (
            <div className={styles.users}>
              {payload.users.map((row) => (
                <article key={row.userId} className={styles.userCard}>
                  <div className={styles.userHead}>
                    <div className={styles.userIdentity}>
                      <strong>{userLabel(row)}</strong>
                      {row.displayName && row.email && <span>{row.email}</span>}
                      <code>{row.userId}</code>
                    </div>
                    <div className={styles.userTotal}>
                      <strong>{formatUsd(row.cost)}</strong>
                      <span>{formatCount(row.calls)} lượt</span>
                    </div>
                  </div>
                  <dl className={styles.userServices}>
                    {serviceRows(row.services).map(([name, usage]) => (
                      <div key={name}><dt>{serviceLabel(name)}</dt><dd>{formatUsd(usage.cost)}</dd></div>
                    ))}
                  </dl>
                </article>
              ))}
            </div>
          ) : (
            <div className={styles.state}>Chưa có nhật ký sử dụng AI trong phạm vi này.</div>
          )}
        </AdminV2Section>
      </>}
    </AdminV2Page>
  );
}
