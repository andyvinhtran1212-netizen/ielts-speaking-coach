'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAdminProfile } from '@/components/admin-access-gate';
import { Dialog, messageOf } from '@/components/admin-directory-ui';
import {
  claimReadback, dismissSuccessBanner, findInstructorReview, instructorGradeHref, instructorQueueFilters,
  instructorQueueHref, instructorQueuePath, instructorReconcilePath, normalizeClaimAck, normalizeInstructorQueue,
  normalizeReleaseAck, pendingInstructorOperation, releaseReadback,
} from '@/lib/admin-writing-instructor-queue-model.mjs';

type Status = 'queued' | 'claimed' | 'edited' | 'delivered' | 'released';
type Review = { id: string; essayId: string; status: Status; claimedBy: string | null; claimedAt: string | null; deliveredAt: string | null; instructorNote: string | null; createdAt: string; updatedAt: string };
type Row = { review: Review; essayId: string; studentEmail: string | null; studentLevel: number; taskType: string; submittedAt: string; ageHours: number; isOverdue: boolean };
type Snapshot = { account: string; view: string; rows: Row[]; malformed: number; readAt: string };
type Pending = { account: string; action: 'claim' | 'release'; reviewId: string; essayId: string | null; startedAt: string };
type Banner = { kind: 'success' | 'warning' | 'error'; title: string; detail: string };

const POLL_INTERVAL_MS = 30_000;
const VIEWS = [
  { id: 'all_active', label: 'Đang hoạt động', note: 'Chờ nhận + đang xử lý' },
  { id: 'queued', label: 'Chờ nhận', note: 'Bài cũ nhất lên trước, chưa ai nhận' },
  { id: 'my_claims', label: 'Bài của tôi', note: 'Đang chữa hoặc đã sửa' },
  { id: 'delivered', label: 'Đã trả', note: 'Lịch sử trả bài chỉ đọc' },
] as const;
const STATUS_COPY: Record<Status, string> = { queued: 'Chờ nhận', claimed: 'Đang review', edited: 'Đã sửa · chờ trả', delivered: 'Đã trả', released: 'Đã thả' };
const TASK_COPY: Record<string, string> = { task1_academic: 'Task 1 Academic', task1_general: 'Task 1 General', task2: 'Task 2' };
const storageKey = (account: string) => `awiq-pending:${account}`;
const statusCodeOf = (caught: unknown) => typeof caught === 'object' && caught !== null && 'status' in caught ? Number((caught as { status?: unknown }).status) : 0;
const definitive = (status: number) => Number.isInteger(status) && status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status);
const formatDate = (value: string) => new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
const formatAge = (hours: number) => hours < 1 ? `${Math.max(1, Math.round(hours * 60))} phút` : hours < 24 ? `${Math.round(hours)} giờ` : `${Math.floor(hours / 24)} ngày ${Math.floor(hours % 24)} giờ`;

function readPending(account: string): Pending | null {
  try { return pendingInstructorOperation(JSON.parse(sessionStorage.getItem(storageKey(account)) || 'null'), account) as Pending | null; } catch { return null; }
}
function writePending(value: Pending | null) {
  if (!value) return;
  sessionStorage.setItem(storageKey(value.account), JSON.stringify(value));
}
function clearPending(account: string) { sessionStorage.removeItem(storageKey(account)); }
function reportContractError(code: 'claim_ack' | 'release_ack' | 'readback_shape' | 'queue_shape' | 'row_shape') {
  try {
    (window as { aver?: { reportError?: (msg: string, extra?: Record<string, unknown>) => void } })
      .aver?.reportError?.('instructor queue contract', { type: 'instructor_queue_contract', code });
  } catch { /* telemetry must not interrupt queue recovery */ }
}

export function AdminWritingInstructorQueue() {
  const profile = useAdminProfile(); const router = useRouter(); const params = useSearchParams();
  const filters = useMemo(() => instructorQueueFilters({ view: params?.get('view'), embed: params?.get('embed'), mocklane: params?.get('mocklane') }), [params]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null); const [loading, setLoading] = useState(true); const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null); const [busy, setBusy] = useState<string | null>(null); const [releaseTarget, setReleaseTarget] = useState<Row | null>(null);
  const [pending, setPending] = useState<Pending | null>(null); const pendingRef = useRef<Pending | null>(null); const requestRef = useRef(0); const accountRef = useRef(profile.id); const loadRunning = useRef(false); accountRef.current = profile.id;
  const current = snapshot?.account === profile.id && snapshot.view === filters.view ? snapshot : null;
  const navigate = useCallback((view: string) => { setBanner(dismissSuccessBanner); router.replace(instructorQueueHref({ ...filters, view }), { scroll: false }); }, [filters, router]);

  const loadQueue = useCallback(async (quiet = false) => {
    if (loadRunning.current && quiet) return null;
    const request = ++requestRef.current; const account = profile.id; const view = filters.view; loadRunning.current = true;
    if (!quiet) setLoading(true);
    try {
      const normalized = normalizeInstructorQueue(await window.api.get<unknown>(instructorQueuePath(view, account)));
      if (!normalized) { reportContractError('queue_shape'); throw new Error('Không đọc được hàng chờ (mã: queue_shape). Hãy tải lại trang.'); }
      if (request !== requestRef.current || accountRef.current !== account) return null;
      const next = { account, view, rows: normalized.rows as Row[], malformed: normalized.malformedCount, readAt: new Date().toISOString() };
      setSnapshot(next); setLoadError(null); return next;
    } catch (caught) {
      if (request === requestRef.current && accountRef.current === account) setLoadError(messageOf(caught));
      return null;
    } finally {
      if (request === requestRef.current && accountRef.current === account) { setLoading(false); loadRunning.current = false; }
    }
  }, [filters.view, profile.id]);

  const reconcile = useCallback(async (operation: Pending, announce = true, ackCode?: 'claim_ack' | 'release_ack') => {
    const account = profile.id; pendingRef.current = operation; setBusy(operation.reviewId); if (announce) setBanner({ kind: 'warning', title: 'Đang đối chiếu thao tác', detail: 'Đang kiểm tra lại trên máy chủ, không gửi lại yêu cầu.' });
    const ackSuffix = ackCode ? ` (mã: ${ackCode})` : '';
    try {
      const normalized = normalizeInstructorQueue(await window.api.get<unknown>(instructorReconcilePath(operation)));
      if (!normalized) { reportContractError('readback_shape'); throw new Error('Không kiểm tra được kết quả (mã: readback_shape). Hãy tải lại trang.'); }
      if (accountRef.current !== account) return false;
      const row = findInstructorReview(normalized.rows, operation.reviewId) as Row | null;
      if (operation.action === 'claim') {
        const confirmed = claimReadback(row, account) as Row | null;
        if (confirmed) {
          clearPending(account); pendingRef.current = null; setPending(null); setBanner({ kind: 'success', title: 'Đã xác nhận quyền giữ bài', detail: `Đang mở trang chữa bài.${ackSuffix}` });
          window.location.href = instructorGradeHref(confirmed.essayId, filters); return true;
        }
        if (row?.review.claimedBy && row.review.claimedBy !== account) {
          clearPending(account); pendingRef.current = null; setPending(null); setBanner({ kind: 'warning', title: 'Bài đã có người khác nhận', detail: `Không gửi lại yêu cầu nhận. Hàng chờ sẽ được tải lại.${ackSuffix}` }); await loadQueue(); return false;
        }
        if (row?.review.status === 'queued' && row.review.claimedBy === null) {
          clearPending(account); pendingRef.current = null; setPending(null); setBanner({ kind: 'warning', title: 'Chưa nhận được bài', detail: `Bài vẫn ở trạng thái Chờ nhận. Bạn có thể nhận lại.${ackSuffix}` }); await loadQueue(); return false;
        }
        if (['delivered', 'released'].includes(row?.review.status || '')) {
          clearPending(account); pendingRef.current = null; setPending(null); setBanner({ kind: 'warning', title: 'Bài đã sang bước khác', detail: `Bài không còn chờ nhận. Hàng chờ đã được tải lại.${ackSuffix}` }); await loadQueue(); return false;
        }
        throw new Error(`Máy chủ chưa xác nhận bài thuộc về bạn.${ackSuffix}`);
      }
      const confirmed = releaseReadback(row) as Row | null;
      if (confirmed || (row?.review.claimedBy && row.review.claimedBy !== account)) {
        clearPending(account); pendingRef.current = null; setPending(null); setReleaseTarget(null); setBanner({ kind: 'success', title: 'Đã xác nhận thả bài', detail: `${row?.review.claimedBy ? 'Bài hiện đã được giáo viên khác nhận.' : 'Bài đã trở về hàng chờ.'}${ackSuffix}` }); await loadQueue(); return true;
      }
      if (['delivered', 'released'].includes(row?.review.status || '')) {
        clearPending(account); pendingRef.current = null; setPending(null); setReleaseTarget(null); setBanner({ kind: 'warning', title: 'Bài đã sang bước khác', detail: `Bài không còn ở mục đang chữa; không gửi lại yêu cầu thả.${ackSuffix}` }); await loadQueue(); return true;
      }
      throw new Error(`Máy chủ chưa xác nhận bạn đã thả bài.${ackSuffix}`);
    } catch (caught) {
      const msg = messageOf(caught);
      const tail = ackSuffix && !msg.includes(ackSuffix) ? ackSuffix : '';
      setBanner({ kind: 'error', title: 'Chưa đối chiếu được thao tác', detail: `${msg} Không bấm lại hành động; dùng “Đối chiếu lại”.${tail}` }); return false;
    } finally { setBusy(null); }
  }, [filters, loadQueue, profile.id]);

  useEffect(() => {
    const stored = readPending(profile.id); pendingRef.current = stored; setPending(stored);
    if (stored) void reconcile(stored, false).then((confirmed) => { if (!confirmed) void loadQueue(); });
    else void loadQueue();
  }, [loadQueue, profile.id, reconcile]);
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => { if (!timer) timer = setInterval(() => { if (!document.hidden) void loadQueue(true); }, POLL_INTERVAL_MS); };
    const stop = () => { if (timer) clearInterval(timer); timer = null; };
    const visibility = () => { if (document.hidden) stop(); else { void loadQueue(true); start(); } };
    start(); document.addEventListener('visibilitychange', visibility); return () => { stop(); document.removeEventListener('visibilitychange', visibility); };
  }, [loadQueue]);

  const lastMalformedReportedRef = useRef<string | null>(null);
  useEffect(() => {
    if (current && current.malformed > 0 && lastMalformedReportedRef.current !== current.readAt) {
      lastMalformedReportedRef.current = current.readAt;
      reportContractError('row_shape');
    }
  }, [current]);

  const claim = async (row: Row) => {
    if (pendingRef.current) return;
    const operation: Pending = { account: profile.id, action: 'claim', reviewId: row.review.id, essayId: row.essayId, startedAt: new Date().toISOString() };
    pendingRef.current = operation; writePending(operation); setPending(operation); setBusy(row.review.id); setBanner(null);
    try {
      const raw = await window.api.post<unknown>(`/admin/instructor/reviews/${encodeURIComponent(row.review.id)}/claim`, {});
      if (!normalizeClaimAck(raw, row.review.id, profile.id)) {
        reportContractError('claim_ack');
        await reconcile(operation, false, 'claim_ack');
        return;
      }
      await reconcile(operation, false);
    } catch (caught) {
      const status = statusCodeOf(caught);
      if (definitive(status)) { clearPending(profile.id); pendingRef.current = null; setPending(null); setBanner({ kind: 'error', title: 'Không nhận được bài', detail: messageOf(caught) }); }
      else await reconcile(operation, false);
    } finally { setBusy(null); }
  };

  const release = async () => {
    const row = releaseTarget; if (!row || pendingRef.current) return;
    const operation: Pending = { account: profile.id, action: 'release', reviewId: row.review.id, essayId: row.essayId, startedAt: new Date().toISOString() };
    pendingRef.current = operation; writePending(operation); setPending(operation); setBusy(row.review.id); setBanner(null);
    try {
      const raw = await window.api.post<unknown>(`/admin/instructor/reviews/${encodeURIComponent(row.review.id)}/release`, {});
      if (!normalizeReleaseAck(raw, row.review.id)) {
        reportContractError('release_ack');
        await reconcile(operation, false, 'release_ack');
        return;
      }
      await reconcile(operation, false);
    } catch (caught) {
      const status = statusCodeOf(caught);
      if (status === 403) await reconcile(operation, false);
      else if (definitive(status)) { clearPending(profile.id); pendingRef.current = null; setPending(null); setReleaseTarget(null); setBanner({ kind: 'error', title: 'Không thả được bài', detail: messageOf(caught) }); }
      else await reconcile(operation, false);
    } finally { setBusy(null); }
  };

  const refreshQueue = () => { setBanner(dismissSuccessBanner); void loadQueue(); };
  const rows = current?.rows || [];
  const mutationsBlocked = Boolean(busy || pending);
  return <main className="awi-shell">
    <header className="awi-hero"><div><p className="awi-eyebrow">Writing · Bài chờ giáo viên chữa</p><h1>Hàng chờ giáo viên</h1><p>Nhận bài theo thứ tự nộp, sửa nhận xét, rồi trả bài cho học viên.</p></div><div className="awi-hero__actions"><a className="adm-btn-secondary" href="/admin/writing">Về trang Writing</a><button className="adm-btn-primary" type="button" disabled={loading || Boolean(busy)} onClick={refreshQueue}>{loading ? 'Đang tải lại…' : 'Tải lại hàng chờ'}</button></div></header>
    <section className="awi-flow" aria-label="Chu trình chữa bài"><div><span>01</span><strong>Nhận bài</strong><small>Mỗi bài một người chữa</small></div><i>→</i><div><span>02</span><strong>Sửa nhận xét</strong><small>Mở bài và chỉnh</small></div><i>→</i><div><span>03</span><strong>Trả bài</strong><small>Học viên thấy sau khi trả</small></div></section>
    {banner && <div className={`awi-banner is-${banner.kind}`} role={banner.kind === 'error' ? 'alert' : 'status'}><div><strong>{banner.title}</strong><span>{banner.detail}</span></div>{pending && <button className="adm-btn-secondary adm-btn-sm" type="button" disabled={Boolean(busy)} onClick={() => void reconcile(pending)}>{busy ? 'Đang đối chiếu…' : 'Đối chiếu lại'}</button>}</div>}
    {loadError && current && <div className="awi-banner is-warning" role="alert"><div><strong>Đang hiện danh sách cũ, chưa tải lại được</strong><span>{loadError} · đọc lúc {formatDate(current.readAt)}</span></div></div>}
    {current && current.malformed > 0 && <div className="awi-banner is-warning" role="alert"><div><strong>Dữ liệu bị loại</strong><span>Bỏ qua {current.malformed} dòng lỗi dữ liệu (mã: row_shape).</span></div></div>}
    <nav className="awi-tabs" aria-label="Bộ lọc hàng đợi">{VIEWS.map((item) => <button type="button" className={filters.view === item.id ? 'is-active' : ''} aria-current={filters.view === item.id ? 'page' : undefined} onClick={() => navigate(item.id)} disabled={Boolean(busy)} key={item.id}><span><strong>{item.label}</strong><small>{item.note}</small></span></button>)}</nav>
    <section className="awi-workspace" aria-labelledby="awi-list-title"><header><div><p className="awi-eyebrow">Hàng chờ hiện tại</p><h2 id="awi-list-title">{VIEWS.find((item) => item.id === filters.view)?.label}</h2><p>{filters.view === 'delivered' ? 'Lịch sử đã trả; mở bài ở chế độ xem.' : 'Bài cũ nhất được ưu tiên trước. Tự tải lại mỗi 30 giây, tạm dừng khi bạn chuyển tab.'}</p></div><div className="awi-count"><strong>{rows.length}</strong><span>bài hiển thị</span></div></header>
      {loading && !current ? <div className="awi-state" role="status"><span className="awi-spinner"/><strong>Đang đọc hàng chờ…</strong></div> : loadError && !current ? <div className="awi-state is-error" role="alert"><strong>Không tải được hàng chờ</strong><p>{loadError}</p><button className="adm-btn-secondary" type="button" onClick={refreshQueue}>Thử lại</button></div> : !rows.length ? <div className="awi-state"><strong>{filters.view === 'my_claims' ? 'Bạn chưa giữ bài nào' : filters.view === 'delivered' ? 'Chưa có bài đã trả' : 'Hàng chờ đang trống'}</strong><p>Không có bài nào ở mục này.</p></div> : <div className="awi-list">{rows.map((row) => <QueueRow row={row} adminId={profile.id} filters={filters} busy={busy === row.review.id} mutationsBlocked={mutationsBlocked} onClaim={() => void claim(row)} onRelease={() => { setBanner(dismissSuccessBanner); setReleaseTarget(row); }} key={row.review.id}/>)}</div>}
    </section>
    <Dialog open={releaseTarget !== null} title="Thả bài về hàng chờ?" description="Quyền giữ bài của bạn sẽ được gỡ. Giáo viên khác có thể nhận ngay sau đó." onClose={() => setReleaseTarget(null)} busy={Boolean(busy)} actions={<><button className="adm-btn-secondary" type="button" onClick={() => setReleaseTarget(null)} disabled={Boolean(busy)}>Giữ bài</button><button className="adm-btn-danger" type="button" onClick={() => void release()} disabled={Boolean(busy)}>{busy ? 'Đang đối chiếu…' : 'Xác nhận thả bài'}</button></>}><p className="awi-dialog-copy">Mọi chỉnh sửa đã lưu vẫn được giữ. Chỉ báo xong sau khi đã kiểm tra lại trên máy chủ.</p></Dialog>
  </main>;
}

function QueueRow({ row, adminId, filters, busy, mutationsBlocked, onClaim, onRelease }: { row: Row; adminId: string; filters: { view: string; embed: string; mocklane: string }; busy: boolean; mutationsBlocked: boolean; onClaim: () => void; onRelease: () => void }) {
  const mine = row.review.claimedBy === adminId; const activeMine = mine && ['claimed', 'edited'].includes(row.review.status); const locked = Boolean(row.review.claimedBy) && !mine;
  return <article className={`awi-row${row.isOverdue ? ' is-overdue' : ''}`}><div className="awi-row__age"><span className={row.isOverdue ? 'is-overdue' : row.ageHours >= 24 ? 'is-warning' : ''}>{formatAge(row.ageHours)}</span><time>{formatDate(row.submittedAt)}</time></div><div className="awi-row__student"><strong>{row.studentEmail || 'Học viên chưa có email'}</strong><span>Level {row.studentLevel} · {TASK_COPY[row.taskType] || row.taskType}</span></div><div className="awi-row__status"><span className={`awi-status is-${row.review.status}`}>{STATUS_COPY[row.review.status]}</span>{locked && <small>Người khác đang chữa</small>}{activeMine && <small>Bạn đang giữ bài này</small>}</div><div className="awi-row__actions">{row.review.status === 'queued' && <button className="adm-btn-primary" type="button" onClick={onClaim} disabled={mutationsBlocked}>{busy ? 'Đang đối chiếu…' : 'Nhận bài và mở'}</button>}{activeMine && <><a className="adm-btn-primary" href={instructorGradeHref(row.essayId, filters)}>Mở trang chữa</a><button className="adm-btn-secondary" type="button" onClick={onRelease} disabled={mutationsBlocked}>Thả bài</button></>}{locked && <span className="awi-locked">Đã khóa</span>}{row.review.status === 'delivered' && <a className="adm-btn-secondary" href={instructorGradeHref(row.essayId, filters)}>Xem bài</a>}</div></article>;
}
