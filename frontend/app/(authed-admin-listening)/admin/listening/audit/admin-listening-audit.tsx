'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Field,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  adminV2Styles,
} from '@/components/admin/v2';
import { Button, Notice } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import {
  LISTENING_AUDIT_HEALTH_LABEL,
  LISTENING_AUDIT_SAVED_LABEL,
  LISTENING_AUDIT_TYPE_LABEL,
  classifyListeningAudit,
  filterListeningAuditRows,
  formatListeningAuditDate,
  listeningAuditDetailHref,
  listeningAuditHref,
  normalizeListeningAuditFilters,
  normalizeListeningAuditInventoryPage,
  normalizeListeningAuditSnapshot,
  normalizeListeningAuditUnsupported,
  summarizeListeningAuditRows,
} from '@/lib/admin-listening-audit-model.mjs';

import styles from './admin-listening-audit.module.css';

type TestType = 'all' | 'full' | 'mini' | 'drill' | 'practice';
type HealthFilter = 'all' | 'error' | 'warning' | 'clean' | 'lookup' | 'unverified';
type SavedStatus = 'all' | 'pending' | 'passed' | 'has_issues' | 'fixed';
type Filters = { search: string; type: TestType; health: HealthFilter; saved: SavedStatus };
type TestRow = { id: string; testId: string; title: string; status: 'draft' | 'published' | 'archived'; type: Exclude<TestType, 'all'>; sectionCount: number; audioReadyCount: number; examOnly: boolean; updatedAt: string | null; createdAt: string | null };
type AuditValue = { id: string; testId: string; title: string; status: TestRow['status']; type: TestRow['type']; questionCount: number; sectionCount: number; live: { errorCount: number; warningCount: number; status: 'passed' | 'has_issues'; issueCount: number }; saved: { status: Exclude<SavedStatus, 'all'>; health: { errorCount: number; warningCount: number; status: string } | null; auditedAt: string | null; updatedAt: string | null } };
type UnsupportedAudit = { id: string; testId: string; message: string; saved: AuditValue['saved'] };
type AuditState = { phase: 'loading' } | { phase: 'ready'; value: AuditValue } | { phase: 'unverified'; value: UnsupportedAudit } | { phase: 'error'; message: string };
type CombinedRow = { test: TestRow; audit: AuditState };

const PAGE_LIMIT = 100;
const MAX_TOTAL = 10_000;
const AUDIT_BATCH = 8;
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const TYPE_OPTIONS = Object.entries(LISTENING_AUDIT_TYPE_LABEL) as Array<[TestType, string]>;
const HEALTH_OPTIONS = Object.entries(LISTENING_AUDIT_HEALTH_LABEL) as Array<[HealthFilter, string]>;
const SAVED_OPTIONS = Object.entries(LISTENING_AUDIT_SAVED_LABEL) as Array<[SavedStatus, string]>;
const testStatusLabel = { draft: 'Nháp', published: 'Đã phát hành', archived: 'Đã lưu trữ' };
const testStatusTone = (status: TestRow['status']) => status === 'published' ? adminV2Styles.pillOk : status === 'archived' ? styles.pillFail : undefined;
const savedStatusTone = (status: Exclude<SavedStatus, 'all'>) => status === 'passed' || status === 'fixed' ? adminV2Styles.pillOk : status === 'has_issues' ? styles.pillFail : undefined;

export function AdminListeningAudit() {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const filters = normalizeListeningAuditFilters({ search: params?.get('search'), type: params?.get('type'), health: params?.get('health'), saved: params?.get('saved') }) as Filters;
  const [draft, setDraft] = useState(filters);
  const [tests, setTests] = useState<TestRow[]>([]);
  const [auditById, setAuditById] = useState<Record<string, AuditState>>({});
  const [inventoryAt, setInventoryAt] = useState<string | null>(null);
  const [inventoryLoading, setInventoryLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState({ complete: 0, total: 0 });
  const activeAccount = useRef(profile.id);
  const inventorySequence = useRef(0);
  const scanSequence = useRef(0);
  const inventoryLock = useRef(false);
  const scanLock = useRef(false);
  activeAccount.current = profile.id;

  useEffect(() => setDraft(filters), [filters.search, filters.type, filters.health, filters.saved]);

  const scan = useCallback(async (targets: TestRow[], owner: string) => {
    if (scanLock.current || !targets.length) return;
    const request = ++scanSequence.current;
    scanLock.current = true;
    setScanning(true); setNotice(null); setProgress({ complete: 0, total: targets.length });
    setAuditById((current) => {
      const next = { ...current };
      for (const test of targets) next[test.id] = { phase: 'loading' };
      return next;
    });
    let complete = 0;
    try {
      for (let offset = 0; offset < targets.length; offset += AUDIT_BATCH) {
        const batch = targets.slice(offset, offset + AUDIT_BATCH);
        const results = await Promise.all(batch.map(async (test) => {
          try {
            const raw = await window.api.get<unknown>(`/admin/listening/tests/${encodeURIComponent(test.id)}/audit`);
            const value = normalizeListeningAuditSnapshot(raw, { id: test.id, testId: test.testId }) as AuditValue | null;
            if (!value || value.type !== test.type || value.status !== test.status) throw new Error('Audit GET không khớp identity, loại, status hoặc health contract.');
            return [test.id, { phase: 'ready', value } as AuditState] as const;
          } catch (caught) {
            const unsupported = normalizeListeningAuditUnsupported(caught, { id: test.id, testId: test.testId }) as UnsupportedAudit | null;
            if (unsupported) return [test.id, { phase: 'unverified', value: unsupported } as AuditState] as const;
            return [test.id, { phase: 'error', message: messageOf(caught) } as AuditState] as const;
          }
        }));
        if (request !== scanSequence.current || activeAccount.current !== owner) return;
        setAuditById((current) => {
          const next = { ...current };
          for (const [id, state] of results) next[id] = state;
          return next;
        });
        complete += results.length;
        setProgress({ complete, total: targets.length });
      }
      if (request === scanSequence.current && activeAccount.current === owner) setNotice(`Đã đọc live structural health cho ${targets.length} test.`);
    } finally {
      if (request === scanSequence.current && activeAccount.current === owner) {
        scanLock.current = false; setScanning(false);
      }
    }
  }, []);

  const load = useCallback(async (preserve = true) => {
    if (inventoryLock.current) return;
    const owner = profile.id;
    const request = ++inventorySequence.current;
    inventoryLock.current = true;
    scanSequence.current += 1; scanLock.current = false;
    setInventoryLoading(true); setScanning(false); setInventoryError(null); setNotice(null);
    try {
      const rows: TestRow[] = [];
      const ids = new Set<string>();
      let expectedTotal: number | null = null;
      for (let offset = 0; ; offset += PAGE_LIMIT) {
        const query = new URLSearchParams({ status: 'all', test_type: 'all', search: '', limit: String(PAGE_LIMIT), offset: String(offset) });
        const page = normalizeListeningAuditInventoryPage(await window.api.get<unknown>(`/admin/listening/tests?${query}`), { limit: PAGE_LIMIT, offset }) as { rows: TestRow[]; total: number } | null;
        if (!page) throw new Error('Inventory page sai contract hoặc có dòng không thể kiểm chứng.');
        if (expectedTotal == null) expectedTotal = page.total;
        else if (page.total !== expectedTotal) throw new Error('Tổng test thay đổi trong lúc phân trang; chưa công bố snapshot partial.');
        if (page.total > MAX_TOTAL) throw new Error(`Inventory vượt guard ${MAX_TOTAL} test; cần endpoint bulk trước khi audit.`);
        for (const row of page.rows) {
          if (ids.has(row.id)) throw new Error(`Test UUID ${row.id} lặp giữa các page.`);
          ids.add(row.id); rows.push(row);
        }
        if (rows.length >= page.total) break;
        if (!page.rows.length || page.rows.length < PAGE_LIMIT) throw new Error('Inventory kết thúc sớm trước canonical total; chưa công bố snapshot partial.');
      }
      if (expectedTotal == null || rows.length !== expectedTotal) throw new Error('Số test đã đọc không khớp canonical total.');
      if (request !== inventorySequence.current || activeAccount.current !== owner) return;
      const initial = Object.fromEntries(rows.map((row) => [row.id, { phase: 'loading' } as AuditState]));
      setTests(rows); setAuditById(initial); setInventoryAt(new Date().toISOString());
      await scan(rows, owner);
    } catch (caught) {
      if (request === inventorySequence.current && activeAccount.current === owner) {
        setInventoryError(`${preserve && inventoryAt ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${messageOf(caught)}`);
      }
    } finally {
      if (request === inventorySequence.current && activeAccount.current === owner) {
        inventoryLock.current = false; setInventoryLoading(false);
      }
    }
  }, [profile.id, scan, inventoryAt]);

  useEffect(() => {
    const owner = profile.id;
    activeAccount.current = owner;
    inventorySequence.current += 1; scanSequence.current += 1; inventoryLock.current = false; scanLock.current = false;
    setTests([]); setAuditById({}); setInventoryAt(null); setInventoryError(null); setNotice(null); setProgress({ complete: 0, total: 0 });
    void load(false);
    return () => { inventorySequence.current += 1; scanSequence.current += 1; inventoryLock.current = false; scanLock.current = false; };
  }, [profile.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const combined: CombinedRow[] = tests.map((test) => ({ test, audit: auditById[test.id] || { phase: 'loading' } }));
  const visible = filterListeningAuditRows(combined, filters) as CombinedRow[];
  const summary = summarizeListeningAuditRows(combined) as { total: number; loading: number; lookup: number; error: number; warning: number; clean: number; unverified: number; savedPending: number };
  const activeFilterCount = [filters.search, filters.type !== 'all', filters.health !== 'all', filters.saved !== 'all'].filter(Boolean).length;
  const failedTests = combined.filter((row) => row.audit.phase === 'error').map((row) => row.test);

  const applyFilters = (event: FormEvent) => { event.preventDefault(); router.push(listeningAuditHref(draft)); };
  const retryFailed = () => void scan(failedTests, profile.id);
  const retryOne = (test: TestRow) => void scan([test], profile.id);
  const progressPercent = progress.total ? Math.round(progress.complete / progress.total * 100) : 0;
  const hasInventory = inventoryAt !== null;
  const healthComplete = hasInventory && summary.loading === 0;
  const inventoryLabel = inventoryError ? hasInventory ? 'Snapshot trước · chưa làm mới được' : 'Không hoàn tất'
    : inventoryLoading ? hasInventory ? 'Đang làm mới snapshot' : 'Đang đọc…' : 'Đã đọc đủ inventory';
  const healthHint = !hasInventory ? 'Chưa có inventory hoàn tất'
    : !healthComplete ? 'Chưa đọc xong live health' : inventoryError ? 'Theo snapshot trước' : 'Theo lần đọc live hiện tại';

  return <AdminV2Page className="alqa-shell">
    <AdminV2Header
      eyebrow="Listening · Kiểm soát chất lượng"
      title="Audit chất lượng toàn bộ kho test"
      subtitle="Đọc nhanh cấu trúc và audio hiện tại cho từng test, đồng thời giữ riêng kết quả full audit đã lưu. Lookup failure không bao giờ bị diễn giải thành “sạch”."
      actions={<a className={adminV2Styles.actionLink} href="/admin/listening/tests">Kho test</a>}
    />

    <AdminV2Section id="alqa-boundary-title" eyebrow="Ranh giới đối chiếu" title="Hai kết quả, hai thời điểm khác nhau">
      <div className={styles.boundary}>
        <div className={styles.boundaryCard}><span>Kiểm tra trực tiếp</span><strong>GET vừa đọc</strong><small>Cấu trúc + audio bounds, không gọi LLM</small></div>
        <div className={styles.boundaryCard}><span>Kiểm tra đã lưu</span><strong>Snapshot đã lưu</strong><small>Structural + LLM từ lần chạy gần nhất</small></div>
      </div>
    </AdminV2Section>

    <section className={cx('alqa-summary', styles.summary)} aria-label="Tổng quan audit">
      <div><span>Tổng đề đã đọc</span><strong>{hasInventory ? summary.total : '—'}</strong><small>{inventoryLabel}{inventoryAt ? ` · Đọc ${formatListeningAuditDate(inventoryAt)}` : ''}</small></div>
      <div className={summary.error ? styles.summaryError : undefined}><span>Test có lỗi live</span><strong>{healthComplete ? summary.error : '—'}</strong><small>{healthHint}</small></div>
      <div className={summary.warning ? styles.summaryWarn : undefined}><span>Test có cảnh báo</span><strong>{healthComplete ? summary.warning : '—'}</strong><small>{healthHint}</small></div>
      <div className={summary.lookup ? styles.summaryLookup : undefined}><span>Không tra được</span><strong>{healthComplete ? summary.lookup : '—'}</strong><small>{healthComplete ? 'Không kết luận health cho các lookup thất bại' : healthHint}</small></div>
    </section>

    <AdminV2Section
      id="alqa-list-title"
      eyebrow="Phạm vi đã đọc"
      title="Danh sách kiểm tra chất lượng"
      aside={
        <div className={adminV2Styles.actions}>
          <span className={adminV2Styles.muted}>{hasInventory ? `${visible.length}/${summary.total} test · ${activeFilterCount} bộ lọc · ${summary.savedPending} chưa full audit · ${summary.unverified} chưa xác minh` : inventoryLoading ? 'Đang đọc từ backend…' : 'Chưa có snapshot inventory hoàn tất'}</span>
          <Button variant="secondary" size="sm" disabled={inventoryLoading || scanning} onClick={() => void load()}>{inventoryLoading ? 'Đang tải…' : inventoryError ? 'Thử lại inventory' : 'Làm mới toàn bộ'}</Button>
          {failedTests.length > 0 && <Button variant="secondary" size="sm" disabled={inventoryLoading || scanning} onClick={retryFailed}>Thử lại {failedTests.length} mục lỗi</Button>}
        </div>
      }
    >
      <form className={styles.filters} onSubmit={applyFilters}>
        <AdminV2Field label="Test"><input className={styles.control} type="search" value={draft.search} placeholder="Test ID hoặc tiêu đề" onChange={(event) => setDraft((value) => ({ ...value, search: event.target.value }))} /></AdminV2Field>
        <AdminV2Field label="Loại"><select className={styles.control} value={draft.type} onChange={(event) => setDraft((value) => ({ ...value, type: event.target.value as TestType }))}>{TYPE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></AdminV2Field>
        <AdminV2Field label="Trạng thái trực tiếp"><select className={styles.control} value={draft.health} onChange={(event) => setDraft((value) => ({ ...value, health: event.target.value as HealthFilter }))}>{HEALTH_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></AdminV2Field>
        <AdminV2Field label="Full audit đã lưu"><select className={styles.control} value={draft.saved} onChange={(event) => setDraft((value) => ({ ...value, saved: event.target.value as SavedStatus }))}>{SAVED_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></AdminV2Field>
        <div className={styles.filterActions}>
          <Button variant="primary" size="md" type="submit">Áp dụng</Button>
          {activeFilterCount > 0 && <Button variant="secondary" size="md" onClick={() => router.push('/admin/listening/audit')}>Xóa lọc</Button>}
        </div>
      </form>

      {inventoryError && <Notice kind="error"><strong>Inventory chưa khép kín</strong> <span>{inventoryError}</span></Notice>}
      {summary.lookup > 0 && <Notice kind="warning"><strong>{summary.lookup} test không đọc được audit</strong> <span>Các hàng này được đánh dấu Không tra được và không tính là sạch. Retry chỉ phát GET, không tạo hoặc sửa dữ liệu.</span></Notice>}
      {notice && !scanning && <Notice kind="success"><strong>Live scan hoàn tất</strong> <span>{notice}</span></Notice>}
      {scanning && <div className={styles.progress}><div><strong>Đang đọc live health</strong><span aria-hidden="true">{progress.complete}/{progress.total} test</span></div><div className={styles.progressBar} role="progressbar" aria-label="Tiến độ đọc audit" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent} aria-valuetext={`${progress.complete} trên ${progress.total} test`}><span style={{ width: `${progressPercent}%` }} /></div></div>}
      {inventoryLoading && !tests.length && <div className={styles.state} role="status">Đang phân trang toàn bộ kho test…</div>}
      {!inventoryLoading && !inventoryError && !tests.length && <div className={styles.state}><strong>Kho test đang trống</strong><span>Import một test trước khi chạy quality audit.</span></div>}
      {tests.length > 0 && !visible.length && <div className={styles.state}><strong>Không có test khớp bộ lọc</strong><span>Xóa bớt filter hoặc tìm theo Test ID khác.</span></div>}
      {visible.length > 0 && (
        <div className={styles.tableWrap} role="region" aria-label="Bảng quality audit Listening" tabIndex={0}>
          <table className={cx('alqa-table', styles.table)}>
            <thead><tr><th>Test</th><th>Cấu trúc</th><th>Kiểm tra trực tiếp</th><th>Kiểm tra đã lưu</th><th>Thao tác</th></tr></thead>
            <tbody>{visible.map((row) => <AuditRow key={row.test.id} row={row} busy={inventoryLoading || scanning} onRetry={retryOne} />)}</tbody>
          </table>
        </div>
      )}
    </AdminV2Section>
  </AdminV2Page>;
}

function AuditRow({ row, busy, onRetry }: { row: CombinedRow; busy: boolean; onRetry: (test: TestRow) => void }) {
  const { test, audit } = row;
  const health = classifyListeningAudit(audit) as 'loading' | 'lookup' | 'error' | 'warning' | 'clean' | 'unverified';
  const healthLabel = health === 'unverified' ? 'Chưa xác minh' : health === 'loading' ? 'Đang đọc' : health === 'lookup' ? 'Không tra được' : health === 'error' ? `${audit.phase === 'ready' ? audit.value.live.errorCount : 0} lỗi` : health === 'warning' ? `${audit.phase === 'ready' ? audit.value.live.warningCount : 0} cảnh báo` : 'Sạch';
  const healthTone = health === 'clean' ? adminV2Styles.pillOk : health === 'error' || health === 'lookup' ? styles.pillFail : health === 'warning' ? adminV2Styles.pillWarn : undefined;
  const saved = audit.phase === 'ready' || audit.phase === 'unverified' ? audit.value.saved : null;
  return <tr data-test-id={test.id}>
    <td data-label="Test"><a className={styles.testLink} href={`/admin/listening/tests/${encodeURIComponent(test.id)}`}>{test.testId}</a><strong>{test.title}</strong><small><span className={cx('adm-status-pill', adminV2Styles.pill, testStatusTone(test.status))}>{testStatusLabel[test.status]}</span> · {LISTENING_AUDIT_TYPE_LABEL[test.type]}</small></td>
    <td data-label="Cấu trúc"><strong>{audit.phase === 'ready' ? `${audit.value.questionCount} câu` : `${test.sectionCount} section`}</strong><small>{audit.phase === 'ready' ? `${audit.value.sectionCount} section đã lưu` : `${test.audioReadyCount}/${test.sectionCount} section có audio`}</small></td>
    <td data-label="Kiểm tra trực tiếp"><span className={cx('adm-status-pill', adminV2Styles.pill, healthTone)}>{healthLabel}</span>{audit.phase === 'ready' && <small>{audit.value.live.errorCount} lỗi · {audit.value.live.warningCount} cảnh báo</small>}{audit.phase === 'error' && <small>{audit.message}</small>}{audit.phase === 'unverified' && <small>{audit.value.message}</small>}</td>
    <td data-label="Kiểm tra đã lưu">{saved ? <><span className={cx('adm-status-pill', adminV2Styles.pill, savedStatusTone(saved.status))}>{LISTENING_AUDIT_SAVED_LABEL[saved.status]}</span><small>{saved.auditedAt ? `Chạy ${formatListeningAuditDate(saved.auditedAt)}` : saved.status === 'pending' ? 'Chưa có full run đã lưu' : 'Đã chạy · không rõ thời điểm'}</small></> : <><span className={cx('adm-status-pill', adminV2Styles.pill)}>Chưa xác định</span><small>Chờ live GET</small></>}</td>
    <td data-label="Thao tác"><div className={cx('alqa-actions', styles.rowActions)}><a href={listeningAuditDetailHref(test.id)}>Mở audit detail ↗</a><a href={`/admin/listening/tests/${encodeURIComponent(test.id)}`}>Mở test</a>{audit.phase !== 'unverified' && <button type="button" disabled={busy} onClick={() => onRetry(test)}>Đọc lại GET</button>}</div></td>
  </tr>;
}
