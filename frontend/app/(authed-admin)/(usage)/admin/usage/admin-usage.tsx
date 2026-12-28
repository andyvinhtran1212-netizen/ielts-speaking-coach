'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page, AdminV2Section, Button, Notice } from '@/components/admin/v2';
import {
  filterUsageRows,
  formatUsageCost,
  formatUsageCount,
  formatUsageDate,
  formatUsageSessionsPair,
  normalizeCodeUsagePayload,
  normalizeUsageUsersPayload,
  sortUsageRows,
  summarizeUsageRows,
  usageUserLabel,
} from '@/lib/admin-usage-model.mjs';

import styles from './admin-usage.module.css';
import type { CodeUsagePayload, UsageUser, UsageUsersPayload } from './admin-usage-types';

const SORTS = [
  ['sessions', 'Nhiều phiên nhất'],
  ['last_active', 'Phiên nói gần nhất'],
  ['ai_cost_usd', 'Chi phí AI cao nhất'],
  ['name', 'Tên A–Z'],
] as const;

const ROLE_LABELS: Record<string, string> = {
  user: 'Học viên',
  student: 'Học viên',
  instructor: 'Giảng viên',
  admin: 'Quản trị',
};

function roleLabel(value: string | null) {
  return ROLE_LABELS[value || ''] || value || 'Chưa rõ vai trò';
}

function UsageTable({ rows }: { rows: UsageUser[] }) {
  return (
    <div className={styles.tableWrap}>
      <table className={`${styles.table} aus-table`}>
        <thead><tr><th>Người dùng</th><th>Vai trò</th><th>Phiên nói (xong / mở)</th><th title="Tính lúc bắt đầu phiên, kể cả phiên chưa xong">Phiên nói gần nhất</th><th>Chi phí AI ước tính</th></tr></thead>
        <tbody>{rows.map((row) => <tr key={row.userId}>
          <td data-label="Người dùng"><span className={`${styles.mobileLabel} aus-mobile-label`}>Người dùng</span><div className={styles.person}><strong>{usageUserLabel(row)}</strong>{row.name && row.email && <span>{row.email}</span>}<code>{row.userId}</code></div></td>
          <td data-label="Vai trò"><span className={`${styles.mobileLabel} aus-mobile-label`}>Vai trò</span><span className={`${styles.roleChip} adm-chip`}>{roleLabel(row.role)}</span></td>
          <td data-label="Phiên nói (xong / mở)" className={row.sessions == null ? `${styles.unknownCell} is-unknown` : styles.numberCell}><span className={`${styles.mobileLabel} aus-mobile-label`}>Phiên nói (xong / mở)</span>{row.sessions == null ? '—' : `Phiên nói: ${formatUsageSessionsPair(row.sessionsCompleted, row.sessions)}`}</td>
          <td data-label="Phiên nói gần nhất" className={row.sessions == null ? `${styles.unknownCell} is-unknown` : ''}><span className={`${styles.mobileLabel} aus-mobile-label`}>Phiên nói gần nhất</span>{row.sessions == null ? 'Không đọc được' : row.lastActive ? formatUsageDate(row.lastActive) : 'Chưa có phiên'}</td>
          <td data-label="Chi phí AI ước tính" className={row.aiCostUsd == null ? `${styles.unknownCell} is-unknown` : styles.numberCell}><span className={`${styles.mobileLabel} aus-mobile-label`}>Chi phí AI ước tính</span>{row.aiCostUsd == null ? 'Không đọc được' : formatUsageCost(row.aiCostUsd)}</td>
        </tr>)}</tbody>
      </table>
    </div>
  );
}

export function AdminUsage() {
  const profile = useAdminProfile();
  const searchParams = useSearchParams();
  const codeId = searchParams?.get('code_id')?.trim() || '';
  const dateFrom = searchParams?.get('date_from')?.trim() || '';
  const dateTo = searchParams?.get('date_to')?.trim() || '';
  const scopeKey = `${profile.id}:${codeId || 'all'}:${dateFrom}:${dateTo}`;
  const urlQuery = searchParams?.get('q') || '';
  const urlSort = searchParams?.get('sort') || 'sessions';
  const [query, setQuery] = useState(urlQuery);
  const [sort, setSort] = useState(SORTS.some(([value]) => value === urlSort) ? urlSort : 'sessions');
  const [snapshot, setSnapshot] = useState<{ key: string; value: UsageUsersPayload | CodeUsagePayload } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);
  const payload = snapshot?.key === scopeKey ? snapshot.value : null;

  const load = useCallback(async () => {
    const requestId = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const basePath = '/admin/usage/users';
      let path = basePath;
      if (codeId) {
        path = `/admin/access-codes/${encodeURIComponent(codeId)}/usage`;
      } else if (dateFrom || dateTo) {
        const params = new URLSearchParams();
        if (dateFrom) params.set('date_from', dateFrom);
        if (dateTo) params.set('date_to', dateTo);
        path = `${basePath}?${params.toString()}`;
      }
      const value = await window.api.get<unknown>(path);
      const normalized = codeId ? normalizeCodeUsagePayload(value) : normalizeUsageUsersPayload(value);
      if (!normalized) throw new Error('Dữ liệu hoạt động không đúng định dạng.');
      if (requestId === sequence.current) setSnapshot({ key: scopeKey, value: normalized as UsageUsersPayload | CodeUsagePayload });
    } catch {
      if (requestId === sequence.current) setError('Không thể đọc dữ liệu hoạt động từ máy chủ. Vui lòng thử lại.');
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, [codeId, dateFrom, dateTo, scopeKey]);

  useEffect(() => {
    void load();
    return () => { sequence.current += 1; };
  }, [load]);

  useEffect(() => {
    setQuery(urlQuery);
    setSort(SORTS.some(([value]) => value === urlSort) ? urlSort : 'sessions');
  }, [urlQuery, urlSort]);

  const rows = useMemo(
    () => sortUsageRows(filterUsageRows(payload?.rows || [], query), sort) as UsageUser[],
    [payload, query, sort],
  );
  const summary = useMemo(() => summarizeUsageRows(payload?.rows || []), [payload]);
  const codePayload = codeId && payload ? payload as CodeUsagePayload : null;

  const updateUrl = (nextQuery: string, nextSort: string) => {
    const url = new URL(window.location.href);
    if (nextQuery.trim()) url.searchParams.set('q', nextQuery.trim()); else url.searchParams.delete('q');
    if (nextSort !== 'sessions') url.searchParams.set('sort', nextSort); else url.searchParams.delete('sort');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const updateQuery = (next: string) => { setQuery(next); updateUrl(next, sort); };
  const updateSort = (next: string) => { setSort(next); updateUrl(query, next); };
  const shownSummary = codePayload ? {
    users: codePayload.aggregate.assignedUserCount,
    activeUsers: codePayload.aggregate.totalSessions == null ? null : summary.activeUsers,
    sessions: codePayload.aggregate.totalSessions,
    sessionsCompleted: codePayload.aggregate.totalSessionsCompleted,
    aiCostUsd: codePayload.aggregate.totalAiCostUsd,
    degradedRows: summary.degradedRows,
  } : summary;

  return (
    <AdminV2Page as="main" className={`${styles.shell} aus-shell`}>
      <AdminV2Header
        eyebrow="Vận hành · Hoạt động"
        title={codePayload ? `Hoạt động mã ${codePayload.code.value}` : 'Hoạt động người dùng'}
        subtitle={codePayload
          ? 'Tổng hợp những tài khoản đang gắn với mã này; lịch sử kích hoạt đã gỡ không được tính vào danh sách hiện tại.'
          : 'Đối chiếu số phiên Speaking, lần hoạt động gần nhất và chi phí AI đã ghi nhận theo từng tài khoản.'}
        actions={
          <div className={styles.headerActions}>
            {codeId && <Button variant="secondary" size="sm" href="/admin/activation-codes">← Mã kích hoạt</Button>}
            <Button variant="secondary" size="sm" type="button" onClick={() => void load()} disabled={loading}>
              {loading ? 'Đang làm mới…' : 'Làm mới'}
            </Button>
          </div>
        }
      />

      {error && (
        <Notice
          kind="error"
          title={payload ? 'Không thể làm mới — đang giữ dữ liệu cũ.' : 'Không tải được hoạt động người dùng.'}
          className={styles.notice}
          action={<Button variant="secondary" size="sm" type="button" disabled={loading} onClick={() => void load()}>Thử lại</Button>}
        >
          {error}
        </Notice>
      )}
      {loading && !payload && <div className={styles.state} role="status">Đang tổng hợp hoạt động…</div>}

      {payload && <>
        <section className={styles.summary} aria-label="Tổng quan hoạt động">
          <div className={styles.summaryCard}><span>{codePayload ? 'Đang gắn mã' : 'Tài khoản'}</span><strong>{formatUsageCount(shownSummary.users)}</strong></div>
          <div className={styles.summaryCard}><span>Đã từng hoạt động</span><strong>{formatUsageCount(shownSummary.activeUsers)}</strong></div>
          <div className={styles.summaryCard}><span>Phiên nói (xong / mở)</span><strong>{shownSummary.sessions == null ? '—' : `Phiên nói: ${formatUsageSessionsPair(shownSummary.sessionsCompleted, shownSummary.sessions)}`}</strong></div>
          <div className={styles.summaryCard}><span>Chi phí AI ước tính</span><strong>{formatUsageCost(shownSummary.aiCostUsd)}</strong></div>
        </section>

        {codePayload && (
          <section className={styles.codeContext} aria-label="Thông tin mã">
            <div><span>Loại mã</span><strong>{codePayload.code.codeType || '—'}</strong></div>
            <div><span>Giới hạn phiên</span><strong>{codePayload.code.sessionLimit == null ? 'Không giới hạn' : formatUsageCount(codePayload.code.sessionLimit)}</strong></div>
            <div><span>Mã lớp</span><strong>{codePayload.code.cohortId || 'Không gắn lớp'}</strong></div>
          </section>
        )}
        {shownSummary.degradedRows > 0 && (
          <Notice kind="warning" live="status" title="Một phần số liệu không đọc được." className={styles.notice}>
            {shownSummary.degradedRows} tài khoản có metric bị lỗi; dấu — không có nghĩa là 0.
          </Notice>
        )}
        {payload.malformedCount > 0 && (
          <Notice kind="warning" live="status" title="Dữ liệu không hợp lệ đã bị loại." className={styles.notice}>
            {payload.malformedCount} bản ghi sai định dạng hoặc trùng mã người dùng.
          </Notice>
        )}

        <AdminV2Section
          eyebrow="Danh sách"
          title={codePayload ? 'Người dùng đang gắn mã' : 'Tất cả tài khoản'}
          aside={
            <div className={styles.controls}>
              <label className={styles.field}>
                Tìm người dùng
                <input className={styles.input} aria-label="Tìm người dùng" type="search" value={query} onChange={(event) => updateQuery(event.target.value)} placeholder="Tên, email hoặc mã…" />
              </label>
              <label className={styles.field}>
                Sắp xếp
                <select className={styles.select} aria-label="Sắp xếp" value={sort} onChange={(event) => updateSort(event.target.value)}>
                  {SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
            </div>
          }
        >
          {!codePayload && (dateFrom || dateTo) ? (
            <p className={styles.results} role="status">
              Đang lọc theo ngày mở phiên: đếm phiên mở và phiên xong trong khoảng ngày đã chọn (hạn mức vẫn tính trên toàn lịch sử).
            </p>
          ) : null}
          <p className={styles.results} aria-live="polite">Hiển thị {rows.length} / {payload.rows.length} người dùng</p>
          {rows.length ? <UsageTable rows={rows} /> : (
            <div className={styles.empty}>
              <strong>{payload.rows.length ? 'Không tìm thấy người dùng' : codePayload ? 'Mã chưa có người dùng đang gắn' : 'Chưa có tài khoản nào'}</strong>
              <span>{payload.rows.length ? 'Thử tên, email hoặc mã khác.' : codePayload ? 'Đây là danh sách hiện tại, không phải lịch sử kích hoạt.' : 'Hệ thống chưa trả về tài khoản.'}</span>
            </div>
          )}
        </AdminV2Section>
      </>}
    </AdminV2Page>
  );
}
