'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import {
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  Notice,
  PageState,
  StatCard,
  StatCardGrid,
} from '@/components/admin/v2';
import { useAdminProfile } from '@/components/admin-access-gate';
import {
  filterInstructors,
  formatInstructorCost,
  formatInstructorCount,
  instructorLabel,
  instructorWorkspaceHref,
  normalizeInstructorsPayload,
  summarizeInstructors,
} from '@/lib/admin-instructors-model.mjs';

import type { InstructorMetric, InstructorsPayload } from './admin-instructors-types';
import styles from './admin-instructors.module.css';

// `ain-shell`, `ain-list` and `ain-card` carry no style: they are the anchors of
// `tooling/verify-admin-instructors-flow.mjs`.

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'lỗi không xác định');
}

function Metric({ label, value, note }: { label: string; value: string; note?: string }) {
  return <div className={styles.metric}><dt>{label}</dt><dd>{value}</dd>{note && <small>{note}</small>}</div>;
}

function InstructorCard({ row }: { row: InstructorMetric }) {
  const href = instructorWorkspaceHref(row.instructorId);
  const label = instructorLabel(row);
  return (
    <article className={`ain-card ${styles.card}`}>
      <header className={styles.cardHead}>
        <div className={styles.identity}>
          <span className={styles.avatar} aria-hidden="true">{label.slice(0, 1).toLocaleUpperCase('vi-VN')}</span>
          <div>
            <h3 className={styles.name}>{label}</h3>
            {row.displayName && row.email && <span>{row.email}</span>}
            <code title={row.instructorId}>{row.instructorId}</code>
          </div>
        </div>
        {href && <Button variant="secondary" size="sm" href={href} aria-label={`Mở workspace đã audit của ${label}`}>Mở trang giảng viên <span aria-hidden="true">→</span></Button>}
      </header>
      <dl className={styles.metrics}>
        <Metric label="Học viên thuộc GV" value={formatInstructorCount(row.students)} />
        <Metric label="Đề tự soạn" value={formatInstructorCount(row.prompts)} />
        <Metric label="Bài đã trả" value={formatInstructorCount(row.graded)} />
        <Metric label="Bài từng chấm lại" value={formatInstructorCount(row.regraded)} note="Bởi bất kỳ người chấm nào" />
        <Metric label="Tổng lượt chấm lại" value={formatInstructorCount(row.regradeEvents)} note="Cộng tất cả lượt trên các bài" />
        <Metric label="Token chấm Writing" value={formatInstructorCount(row.tokens)} note="Tất cả phiên bản nhận xét" />
        <Metric label="Chi phí ước tính" value={formatInstructorCost(row.costUsd)} note="Nhận xét Writing · USD" />
      </dl>
    </article>
  );
}

export function AdminInstructors() {
  const profile = useAdminProfile();
  const searchParams = useSearchParams();
  const [query, setQuery] = useState(searchParams?.get('q') || '');
  const [payload, setPayload] = useState<InstructorsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const normalized = normalizeInstructorsPayload(await window.api.get<unknown>('/admin/instructors')) as InstructorsPayload | null;
      if (!normalized) throw new Error('Dữ liệu giảng viên không đúng định dạng.');
      if (requestId === sequence.current) setPayload(normalized);
    } catch (caught) {
      if (requestId === sequence.current) setError(messageOf(caught));
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setPayload(null);
    void load();
    return () => { sequence.current += 1; };
  }, [profile.id, load]);

  const visibleRows = useMemo(() => filterInstructors(payload?.rows || [], query) as InstructorMetric[], [payload, query]);
  const summary = useMemo(() => summarizeInstructors(payload?.rows || []), [payload]);

  const updateQuery = (next: string) => {
    setQuery(next);
    const url = new URL(window.location.href);
    if (next.trim()) url.searchParams.set('q', next.trim());
    else url.searchParams.delete('q');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  return (
    <AdminV2Page className="ain-shell">
      <AdminV2Header
        eyebrow="Đội ngũ · Writing"
        title="Giảng viên"
        subtitle="Đối chiếu danh sách, khối lượng chấm và chi phí Writing theo phạm vi phụ trách chuẩn của từng giảng viên."
        actions={<Button variant="secondary" onClick={() => void load()} disabled={loading}>{loading ? 'Đang làm mới…' : 'Làm mới'}</Button>}
      />

      <section aria-label="Tổng quan giảng viên">
        <StatCardGrid>
          <StatCard label="Giảng viên" value={payload ? formatInstructorCount(summary.instructors) : '—'} />
          <StatCard label="Học viên được gắn" value={payload ? formatInstructorCount(summary.students) : '—'} />
          <StatCard label="Bài đã trả" value={payload ? formatInstructorCount(summary.graded) : '—'} />
          <StatCard label="Chi phí Writing" value={payload ? formatInstructorCost(summary.costUsd) : '—'} />
        </StatCardGrid>
      </section>

      <aside aria-label="Lưu ý về dữ liệu và quyền truy cập">
        <Notice live="none" title="Giám sát chỉ đọc">“Bài từng chấm lại” không quy công cho giảng viên: đó là số bài trong phạm vi của họ đã được bất kỳ ai chấm lại. Khi mở trang giảng viên, mỗi lượt truy cập thay mặt đều được hệ thống ghi nhật ký kiểm tra; nếu không ghi được nhật ký, quyền truy cập bị từ chối.</Notice>
      </aside>

      {error && <Notice
        kind="error"
        title={payload ? 'Không thể làm mới — đang giữ dữ liệu cũ.' : 'Không tải được danh sách giảng viên.'}
        action={<Button variant="secondary" size="sm" disabled={loading} onClick={() => void load()}>Thử lại</Button>}
      >{error}</Notice>}
      {payload && payload.malformedCount > 0 && <Notice kind="warning" live="status">{payload.malformedCount} bản ghi sai định dạng hoặc trùng mã đã bị loại. Tổng số bên dưới có thể chưa đầy đủ.</Notice>}
      {loading && !payload && <PageState kind="loading" title="Đang tổng hợp dữ liệu giảng viên…" />}

      {payload && <div aria-busy={loading}>
        <AdminV2Section
          id="ain-directory-title"
          eyebrow="Danh sách"
          title="Phạm vi giảng viên"
          aside={<label className={styles.search}><span>Tìm giảng viên</span><input type="search" value={query} onChange={(event) => updateQuery(event.target.value)} placeholder="Tên, email hoặc mã…" /></label>}
        >
          <p className={styles.results} aria-live="polite">Hiển thị {formatInstructorCount(visibleRows.length)} / {formatInstructorCount(payload.rows.length)} giảng viên</p>
          {visibleRows.length ? <div className={`ain-list ${styles.list}`}>{visibleRows.map((row) => <InstructorCard key={row.instructorId} row={row} />)}</div>
            : <PageState
                kind="empty"
                title={payload.rows.length ? 'Không tìm thấy giảng viên' : 'Chưa có tài khoản giảng viên'}
                body={payload.rows.length ? 'Thử tên, email hoặc mã khác.' : 'Hệ thống chưa trả về tài khoản có vai trò giảng viên.'}
              />}
        </AdminV2Section>
      </div>}
    </AdminV2Page>
  );
}
