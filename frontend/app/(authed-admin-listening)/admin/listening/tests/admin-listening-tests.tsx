'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Dialog, AdminV2Header, AdminV2Page, Button, Notice } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  LISTENING_STATUS_LABEL, formatListeningContentDate, listeningTestViewHref,
  normalizeListeningTestList, normalizeListeningTestMutationReadback,
} from '@/lib/admin-listening-content-model.mjs';
import {
  CONTENT_VIEW_TABS, contentSkillHref, contentViewApiParams, normalizeContentViewTab,
} from '@/lib/admin-content-skill-model.mjs';
import { consumeListeningTestDeleteReceipt, listeningTestDeleteReceiptKey } from '@/lib/admin-listening-test-detail-model.mjs';

import styles from './admin-listening-tests.module.css';

type Status = 'draft' | 'published' | 'archived';
type ViewTab = 'active' | 'draft' | 'published' | 'archived' | 'copies' | 'all';
type TestType = 'all' | 'exam' | 'full' | 'mini' | 'drill' | 'practice';
type Row = { id: string; testId: string; status: Status; type: Exclude<TestType, 'all' | 'exam'>; title: string; bandTarget: number | null; accentProfile: string[]; sectionCount: number; audioReadyCount: number; examOnly: boolean; isPublic: boolean; createdAt: string | null; updatedAt: string | null };
type Snapshot = { key: string; rows: Row[]; total: number; malformedCount: number; readAt: string };
type Action = { row: Row; kind: 'status'; status: Status } | { row: Row; kind: 'visibility'; isPublic: boolean };
type DeleteReceipt = { kind: 'success' | 'warning'; text: string };

const PAGE_SIZE = 20;
const VALID_TYPES = new Set<TestType>(['all', 'exam', 'full', 'mini', 'drill', 'practice']);
const TYPE_OPTIONS: Array<{ value: TestType; label: string }> = [
  { value: 'all', label: 'Tất cả loại' }, { value: 'exam', label: 'Đề thi' },
  { value: 'full', label: 'Đề đầy đủ' }, { value: 'mini', label: 'Đề ngắn' },
  { value: 'drill', label: 'Luyện kỹ năng' }, { value: 'practice', label: 'Luyện nhanh' },
];
const TYPE_LABEL = { full: 'Đề đầy đủ', mini: 'Đề ngắn', drill: 'Luyện kỹ năng', practice: 'Luyện nhanh' } as const;
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const statusPillClass = (status: string) => status === 'published' ? styles.pillLive : status === 'archived' ? styles.pillFailed : styles.pillNew;

export function AdminListeningTests({ embedded = false }: { embedded?: boolean } = {}) {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const rawType = (embedded ? params?.get('test_type') : params?.get('type')) || '';
  const filters = {
    status: normalizeContentViewTab(params?.get('status')) as ViewTab,
    type: (VALID_TYPES.has(rawType as TestType) ? rawType : 'all') as TestType,
    search: (params?.get('search') ?? '').trim().slice(0, 80),
    page: Math.max(1, Number.parseInt(params?.get('page') ?? '1', 10) || 1),
  };
  const hrefFor = useCallback((next: { status: ViewTab; type: TestType; search: string; page: number }) => (
    embedded
      ? contentSkillHref('listening', 'items', {
          type: 'tests',
          status: next.status !== 'active' ? next.status : undefined,
          test_type: next.type !== 'all' ? next.type : undefined,
          search: next.search || undefined,
          page: next.page > 1 ? String(next.page) : undefined,
        })
      : listeningTestViewHref(next)
  ), [embedded]);
  const [searchDraft, setSearchDraft] = useState(filters.search);
  const offset = (filters.page - 1) * PAGE_SIZE;
  const key = `${profile.id}:${filters.status}:${filters.type}:${filters.search}:${offset}`;
  const sequence = useRef(0);
  const scope = useRef(key);
  const receiptProfile = useRef<string | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleteReceipt, setDeleteReceipt] = useState<DeleteReceipt | null>(null);
  const current = snapshot?.key === key ? snapshot : null;

  useEffect(() => setSearchDraft(filters.search), [filters.search]);
  useEffect(() => {
    if (receiptProfile.current === profile.id) return;
    receiptProfile.current = profile.id;
    setDeleteReceipt(null);
    const receiptKey = listeningTestDeleteReceiptKey(profile.id);
    setDeleteReceipt(consumeListeningTestDeleteReceipt(receiptKey) as DeleteReceipt | null);
  }, [profile.id]);
  useEffect(() => {
    if (searchDraft === filters.search) return;
    const timer = window.setTimeout(() => router.replace(hrefFor({ ...filters, search: searchDraft, page: 1 })), 350);
    return () => window.clearTimeout(timer);
  }, [hrefFor, filters.status, filters.type, filters.search, filters.page, router, searchDraft]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async (preserve = true) => {
    const request = ++sequence.current;
    const owner = key;
    setLoading(true); setLoadError(null);
    const viewParams = contentViewApiParams(filters.status) as Record<string, string>;
    const query = new URLSearchParams({
      ...viewParams,
      test_type: filters.type,
      search: filters.search,
      limit: String(PAGE_SIZE),
      offset: String(offset),
    });
    try {
      const normalized = normalizeListeningTestList(
        await window.api.get<unknown>(`/admin/listening/tests?${query}`),
        { ...filters, limit: PAGE_SIZE, offset },
      ) as { rows: Row[]; malformedCount: number; total: number } | null;
      if (!normalized) throw new Error('Phản hồi danh sách test không đúng contract canonical.');
      if (request !== sequence.current || scope.current !== owner) return false;
      const lastPage = Math.max(1, Math.ceil(normalized.total / PAGE_SIZE));
      if (!normalized.rows.length && filters.page > lastPage) { router.replace(hrefFor({ ...filters, page: lastPage })); return false; }
      setSnapshot({ key: owner, rows: normalized.rows, total: normalized.total, malformedCount: normalized.malformedCount, readAt: new Date().toISOString() });
      return true;
    } catch (caught) {
      if (request === sequence.current && scope.current === owner) setLoadError(`${preserve && current ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${messageOf(caught)}`);
      return false;
    } finally { if (request === sequence.current && scope.current === owner) setLoading(false); }
  }, [current, filters.status, filters.type, filters.search, filters.page, key, offset, router, hrefFor]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    scope.current = key; setSnapshot(null); setLoadError(null); setNotice(null); setAction(null); setBusy(false); void load(false);
    return () => { sequence.current += 1; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const setFilter = (patch: Partial<typeof filters>) => router.push(hrefFor({ ...filters, ...patch, page: 1 }));
  const mutate = async () => {
    if (!action || busy) return;
    const target = action; const owner = key;
    setBusy(true); setLoadError(null); setNotice(null);
    try {
      if (target.kind === 'status') await window.api.patch(`/admin/listening/tests/${encodeURIComponent(target.row.id)}/status`, { status: target.status });
      else await window.api.patch(`/admin/listening/tests/${encodeURIComponent(target.row.id)}`, { is_public: target.isPublic });
      const readback = normalizeListeningTestMutationReadback(await window.api.get<unknown>(`/admin/listening/tests/${encodeURIComponent(target.row.id)}`), target.row.id, target.kind === 'status' ? { status: target.status } : { isPublic: target.isPublic });
      if (!readback) throw new Error('Backend chưa xác nhận thay đổi vừa chọn.');
      if (scope.current !== owner) return;
      const refreshed = await load(false);
      if (scope.current !== owner) return;
      setAction(null);
      const saved = target.kind === 'status' ? LISTENING_STATUS_LABEL[target.status] : target.isPublic ? 'công khai trên web' : 'ẩn khỏi kho tự luyện';
      setNotice(refreshed ? `Đã đối chiếu backend: ${saved}.` : `Backend đã xác nhận ${saved}, nhưng danh sách chưa làm mới được. Dùng “Làm mới” để đối chiếu lại.`);
    } catch (caught) {
      if (scope.current === owner) setLoadError(`Không xác nhận được thay đổi canonical: ${messageOf(caught)}. Danh sách chưa được sửa lạc quan.`);
    } finally { if (scope.current === owner) setBusy(false); }
  };

  const maxPage = current ? Math.max(1, Math.ceil(current.total / PAGE_SIZE)) : 1;
  const canSearchArchived = Boolean(current && !current.rows.length && filters.status === 'active' && filters.search);

  return (
    <AdminV2Page as={embedded ? 'div' : 'main'} className={cx(styles.shell, !embedded && styles.standalone)}>
      {!embedded && (
        <AdminV2Header
          eyebrow="Listening · Quản lý kho đề"
          title="Kho test Listening"
          subtitle="Đối chiếu cấu trúc section, audio và chọn đề công khai hoặc ẩn độc lập với mock test."
          actions={(
            <div className={styles.heroActions}>
              <Button variant="primary" size="sm" href="/admin/listening/import-fulltest">Import full test</Button>
              <Button variant="secondary" size="sm" href="/admin/listening/import-drills">Import skill drill</Button>
              <Button variant="secondary" size="sm" href="/admin/listening/audit">Audit chất lượng</Button>
            </div>
          )}
        />
      )}

      <section className={styles.boundary} aria-labelledby="alt-boundary-title">
        <div>
          <p className={styles.eyebrow}>Phạm vi phân phối</p>
          <h2 id="alt-boundary-title">Phát hành và hiển thị web là hai trạng thái riêng</h2>
        </div>
        <div>
          <span className={cx(styles.pill, styles.pillLive)}>Đã phát hành</span>
          <p>Đã qua cổng audio và có thể được phân phối.</p>
        </div>
        <div>
          <span className={cx(styles.scopePill, styles.scopeExam)}>Đang ẩn</span>
          <p>Vẫn có thể gán mock test hoặc giao riêng cho lớp.</p>
        </div>
      </section>

      <section className={styles.library} aria-labelledby="alt-list-title">
        <div className={styles.sectionHead}>
          <div>
            <p>Danh sách chính thức</p>
            <h2 id="alt-list-title">Các bộ đề đã lưu</h2>
            <span>{current ? `${current.total} test · đọc lúc ${formatListeningContentDate(current.readAt)}` : 'Đang đọc từ backend…'}</span>
          </div>
          <Button variant="secondary" size="sm" loading={loading} loadingLabel="Đang tải…" disabled={busy} onClick={() => void load()}>
            Làm mới
          </Button>
        </div>

        <div className={styles.toolbar}>
          <nav className={styles.statusTabs} aria-label="Lọc trạng thái">
            {CONTENT_VIEW_TABS.map((item) => (
              <button
                className={styles.tabBtn}
                type="button"
                key={item.id}
                aria-current={filters.status === item.id ? 'page' : undefined}
                onClick={() => setFilter({ status: item.id as ViewTab })}
              >
                {item.label}
              </button>
            ))}
          </nav>
          <div className={styles.toolbarFields}>
            <label className={styles.field}>
              <span>Loại test</span>
              <select value={filters.type} onChange={(event) => setFilter({ type: event.target.value as TestType })}>
                {TYPE_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </label>
            <label className={cx(styles.field, styles.searchField)}>
              <span>Tìm Test ID</span>
              <input type="search" value={searchDraft} placeholder="ILR-LIS-…" onChange={(event) => setSearchDraft(event.target.value)} />
            </label>
          </div>
        </div>

        {loadError && (
          <Notice kind="error" className={styles.notice} title="Cần kiểm tra">
            {loadError}
          </Notice>
        )}
        {notice && (
          <Notice kind="success" className={styles.notice} title="Đã lưu">
            {notice}
          </Notice>
        )}
        {deleteReceipt && (
          <Notice
            kind={deleteReceipt.kind === 'warning' ? 'warning' : 'success'}
            className={styles.notice}
            title={deleteReceipt.kind === 'warning' ? 'Đã xóa, cần dọn storage' : 'Đã xóa'}
          >
            {deleteReceipt.text}
          </Notice>
        )}
        {!!current?.malformedCount && (
          <Notice kind="warning" className={styles.notice} title="Dữ liệu cần kiểm tra">
            Đã loại {current.malformedCount} dòng sai contract hoặc không khớp bộ lọc; tổng backend vẫn được giữ nguyên.
          </Notice>
        )}

        <p className={styles.audioScope}>Số audio trong bảng chỉ đếm các section có file riêng, không tính audio full test hoặc bản ghép. Mở test để xem nguồn phát đầy đủ.</p>

        {loading && !current && <div className={styles.empty} role="status">Đang đọc kho test…</div>}
        {current && !current.rows.length && (
          <div className={styles.empty}>
            <strong>Không có test phù hợp</strong>
            <span>Thử bộ lọc khác hoặc nhập một gói đề mới.</span>
            {canSearchArchived && (
              <Button variant="secondary" size="sm" onClick={() => setFilter({ status: 'all' })}>
                Tìm cả bản đã cất
              </Button>
            )}
          </div>
        )}
        {!!current?.rows.length && (
          <div className={styles.tableWrap} role="region" aria-label="Bảng test Listening" tabIndex={0}>
            <table className={styles.table}>
              <thead>
                <tr><th>Test</th><th>Loại & phạm vi</th><th>Cấu trúc</th><th>Trạng thái</th><th>Thao tác</th></tr>
              </thead>
              <tbody>
                {current.rows.map((row) => <TestRow key={row.id} row={row} busy={busy} onAction={setAction} />)}
              </tbody>
            </table>
          </div>
        )}
        {current && current.total > PAGE_SIZE && (
          <nav className={styles.pagination} aria-label="Phân trang test">
            <Button variant="secondary" size="sm" disabled={loading || busy || filters.page === 1} onClick={() => router.push(hrefFor({ ...filters, page: filters.page - 1 }))}>← Trước</Button>
            <span>Trang {filters.page}/{maxPage} · {current.total} test</span>
            <Button variant="secondary" size="sm" disabled={loading || busy || offset + PAGE_SIZE >= current.total} onClick={() => router.push(hrefFor({ ...filters, page: filters.page + 1 }))}>Sau →</Button>
          </nav>
        )}
      </section>

      <AdminV2Dialog
        open={Boolean(action)}
        title={dialogTitle(action)}
        busy={busy}
        onClose={() => setAction(null)}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setAction(null)}>Hủy</Button>
            <Button
              variant={action?.kind === 'status' && action.status === 'archived' ? 'danger' : 'primary'}
              size="sm"
              loading={busy}
              loadingLabel="Đang đối chiếu…"
              onClick={() => void mutate()}
            >
              Xác nhận thay đổi
            </Button>
          </div>
        )}
      >
        <p>{dialogDescription(action)}</p>
      </AdminV2Dialog>
    </AdminV2Page>
  );
}

function TestRow({ row, busy, onAction }: { row: Row; busy: boolean; onAction: (action: Action) => void }) {
  const statusActions: Array<{ status: Status; label: string }> = row.status === 'draft'
    ? [{ status: 'published', label: 'Phát hành' }, { status: 'archived', label: 'Lưu trữ' }]
    : row.status === 'published'
      ? [{ status: 'archived', label: 'Lưu trữ' }]
      : [{ status: 'draft', label: 'Khôi phục' }];
  return (
    <tr data-test-id={row.id}>
      <td data-label="Test">
        <div className={styles.cellStack}>
          <a className={styles.titleLink} href={`/admin/listening/tests/${encodeURIComponent(row.id)}`}>{row.testId}</a>
          <strong>{row.title}</strong>
          <small>{row.bandTarget == null ? 'Chưa đặt band' : `Band ${row.bandTarget}`} · {row.accentProfile.join(' · ') || 'Chưa đặt giọng đọc'}</small>
        </div>
      </td>
      <td data-label="Loại & phạm vi">
        <div className={styles.cellStack}>
          <span>{TYPE_LABEL[row.type]}</span>
          <span className={cx(styles.scopePill, row.isPublic ? styles.scopeLibrary : styles.scopeExam)}>
            {row.isPublic ? 'Công khai trên web' : 'Đang ẩn'}
          </span>
        </div>
      </td>
      <td data-label="Cấu trúc">
        <div className={styles.cellStack}>
          <strong>{row.sectionCount} section</strong>
          <small>{row.audioReadyCount}/{row.sectionCount} section có audio</small>
        </div>
      </td>
      <td data-label="Trạng thái">
        <div className={styles.cellStack}>
          <span className={cx(styles.pill, statusPillClass(row.status))}>{LISTENING_STATUS_LABEL[row.status]}</span>
          <time dateTime={row.updatedAt || row.createdAt || undefined}>{formatListeningContentDate(row.updatedAt || row.createdAt)}</time>
        </div>
      </td>
      <td data-label="Thao tác">
        <div className={styles.actions}>
          <a className={styles.actionLink} href={`/admin/listening/tests/${encodeURIComponent(row.id)}`}>Mở test</a>
          <a className={styles.actionLink} href={`/admin/listening/tests/${encodeURIComponent(row.id)}#sections`}>Sections</a>
          {statusActions.map((item) => (
            <button className={styles.actionBtn} type="button" key={item.status} disabled={busy} onClick={() => onAction({ row, kind: 'status', status: item.status })}>
              {item.label}
            </button>
          ))}
          <button className={styles.actionBtn} type="button" disabled={busy} onClick={() => onAction({ row, kind: 'visibility', isPublic: !row.isPublic })}>
            {row.isPublic ? 'Ẩn khỏi web' : 'Mở công khai'}
          </button>
        </div>
      </td>
    </tr>
  );
}

function dialogTitle(action: Action | null) {
  if (!action) return '';
  return action.kind === 'status'
    ? `Chuyển ${action.row.testId} sang ${LISTENING_STATUS_LABEL[action.status]}?`
    : `${action.isPublic ? 'Mở công khai' : 'Ẩn'} ${action.row.testId}?`;
}

function dialogDescription(action: Action | null) {
  if (!action) return '';
  if (action.kind === 'status') {
    return action.status === 'published'
      ? 'Backend sẽ kiểm cổng audio trước khi phát hành. UI chỉ xác nhận sau canonical GET.'
      : 'Đề sẽ không còn hiển thị cho học viên; dữ liệu attempt vẫn được giữ.';
  }
  return 'Việc gán đề cho mock test hoặc lớp học không thay đổi.';
}
