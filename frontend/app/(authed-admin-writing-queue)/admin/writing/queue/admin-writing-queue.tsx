'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { getAdminCohorts } from '@/lib/admin-cohorts-api';
import { getAdminWritingQueuePage } from '@/lib/admin-writing-queue-api';
import {
  AdminV2Dialog,
  AdminV2Header,
  AdminV2Page,
  AdminV2StatusBanner,
  Button,
  Notice,
  PageState,
  adminV2MessageOf as messageOf,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  isWritingEssayOverdue,
  normalizeBulkDelivery,
  normalizeSkipGrading,
  normalizeStartGrading,
  normalizeWritingQueueStatusReadback,
  normalizeWritingQueueCohorts,
  normalizeWritingQueueFilters,
  normalizeWritingQueuePage,
  shouldPollWritingQueue,
  summarizePartialBulkDeliverFailure,
  writingMockMinimum,
  writingQueueApiQuery,
  writingQueueDestination,
  writingQueueFetchKey,
  writingQueueSearch,
} from '@/lib/admin-writing-queue-model.mjs';

import styles from './admin-writing-queue.module.css';
import type { QueueBanner, QueueCohort, QueueConfirm, QueueFilters, QueueLane, QueueRow } from './admin-writing-queue-types';

const LANES: { id: QueueLane; label: string; description: string }[] = [
  { id: 'grading', label: 'Đang chấm', description: 'AI đang xử lý' },
  { id: 'graded', label: 'Cần duyệt', description: 'Chờ kiểm tra feedback' },
  { id: 'reviewed', label: 'Chờ trả', description: 'Đã duyệt, chưa phát hành' },
  { id: 'delivered', label: 'Đã trả', description: 'Học viên đã nhận' },
  { id: 'all', label: 'Tất cả', description: 'Toàn bộ bài thường' },
  { id: 'mock', label: 'Mock Writing', description: 'Quyết định bài thi thử' },
];
const TASK_LABELS: Record<string, string> = { task1_academic: 'Task 1 · Academic', task1_general: 'Task 1 · General', task2: 'Task 2' };
const STATUS_LABELS: Record<string, string> = { pending: 'Chờ chấm', grading: 'Đang chấm', graded: 'Cần duyệt', reviewed: 'Chờ trả', delivered: 'Đã trả', failed: 'Chấm lỗi' };
const GRADING_POLL_MS = 8000;
const QUEUE_KEY = 'gradeQueue';

function formatDate(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Không rõ' : new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' }).format(date);
}

function ageLabel(value: string | null) {
  if (!value) return '—';
  const time = Date.parse(value);
  if (Number.isNaN(time)) return 'Không rõ';
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
  if (minutes < 60) return `${minutes} phút`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} giờ` : `${Math.floor(hours / 24)} ngày`;
}

function taskLabel(task: string) {
  return TASK_LABELS[task] || task;
}

function statusLabel(status: string) {
  return STATUS_LABELS[status] || 'Không rõ trạng thái';
}

function StatusPill({ status }: { status: string }) {
  const tone = status === 'delivered' ? adminV2Styles.pillOk
    : status === 'graded' || status === 'failed' ? adminV2Styles.pillWarn : undefined;
  return <span className={cx(adminV2Styles.pill, tone)}>{statusLabel(status)}</span>;
}

function RowBadges({ row, mock }: { row: QueueRow; mock: boolean }) {
  const minimum = writingMockMinimum(row.taskType);
  const short = row.wordCount < minimum;
  return <div className={styles.badges}>
    {row.isSelfPractice && <span title="Bài tự luyện từ Kho đề">Tự luyện</span>}
    {row.analysisLevel != null && <span title="Cấp độ phân tích AI">L{row.analysisLevel}</span>}
    {row.task1ImageMissing && <span className={styles.badgeWarn} title="Task 1 được chấm khi thiếu hình đề">Thiếu hình</span>}
    {mock && <span className={short ? styles.badgeWarn : undefined} title={`Tối thiểu ${minimum} từ`}>{row.wordCount} từ{short ? ` / ${minimum}` : ''}</span>}
  </div>;
}

export function AdminWritingQueue() {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const filters = useMemo(() => normalizeWritingQueueFilters({
    status: params?.has('status') ? params.get('status') : undefined,
    cohort_id: params?.get('cohort_id') || '',
    overdue: params?.get('overdue') || '',
    mocklane: params?.get('mocklane') || '',
    embed: params?.get('embed') || '',
    queue_status: params?.get('queue_status') || '',
    self_practice: params?.get('self_practice') || '',
    q: params?.get('q') || '',
    page: params?.get('page') || '',
    page_size: params?.get('page_size') || '',
  }) as QueueFilters, [params]);
  const fetchKey = writingQueueFetchKey(filters);
  const keyedFetch = `${profile.id}\u0000${fetchKey}`;
  const currentViewKey = useRef('');
  const [snapshot, setSnapshot] = useState<{ key: string; rows: QueueRow[]; malformed: number; returned: number; total: number; totalComplete: boolean } | null>(null);
  const [cohortSnapshot, setCohortSnapshot] = useState<{ account: string; rows: QueueCohort[]; malformed: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cohortError, setCohortError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [banner, setBanner] = useState<QueueBanner>(null);
  const [confirm, setConfirm] = useState<QueueConfirm>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [query, setQuery] = useState(filters.query);
  const page = filters.page;
  const pageSize = filters.pageSize;
  const queueSequences = useRef(new Map<string, number>());
  const cohortSequence = useRef(0);
  const mutationAccount = useRef('');
  const mutationSequence = useRef(0);
  const lastLoadedPageRef = useRef<{ key: string; normalized: { rows: QueueRow[]; malformedCount: number; returnedCount: number; total: number; totalComplete: boolean; limit: number; offset: number } } | null>(null);
  const profileId = useRef(profile.id); profileId.current = profile.id;
  const viewKey = `${keyedFetch}\u0000${page}\u0000${pageSize}`;
  currentViewKey.current = viewKey;
  const rows = snapshot?.key === viewKey ? snapshot.rows : [];
  const cohorts = cohortSnapshot?.account === profile.id ? cohortSnapshot.rows : [];
  const hasSnapshot = snapshot?.key === viewKey;

  const loadQueue = useCallback(async (target: QueueFilters, silent = false, targetPage = page, targetPageSize = pageSize): Promise<QueueRow[] | null> => {
    const account = profile.id;
    const key = `${account}\u0000${writingQueueFetchKey(target)}\u0000${targetPage}\u0000${targetPageSize}`;
    const requestId = (queueSequences.current.get(key) || 0) + 1;
    queueSequences.current.set(key, requestId);
    const isCurrentView = () => currentViewKey.current === key && profileId.current === account;
    if (!silent && isCurrentView()) setLoading(true);
    if (isCurrentView()) setLoadError(null);
    try {
      const normalized = normalizeWritingQueuePage(await getAdminWritingQueuePage(writingQueueApiQuery(target, {
        limit: targetPageSize,
        offset: (targetPage - 1) * targetPageSize,
      }))) as { rows: QueueRow[]; malformedCount: number; returnedCount: number; total: number; totalComplete: boolean; limit: number; offset: number } | null;
      if (requestId !== queueSequences.current.get(key) || profileId.current !== account) return null;
      if (!normalized) throw new Error('Danh sách bài viết không đúng định dạng.');
      if (isCurrentView()) {
        lastLoadedPageRef.current = { key, normalized };
        setSnapshot({ key, rows: normalized.rows, malformed: normalized.malformedCount, returned: normalized.returnedCount, total: normalized.total, totalComplete: normalized.totalComplete });
        setSelected(new Set());
      }
      return normalized.rows;
    } catch (caught) {
      if (requestId === queueSequences.current.get(key) && isCurrentView()) setLoadError(messageOf(caught));
      return null;
    } finally {
      if (requestId === queueSequences.current.get(key) && isCurrentView()) setLoading(false);
    }
  }, [page, pageSize, profile.id]);

  const loadCohorts = useCallback(async () => {
    const account = profile.id;
    const requestId = ++cohortSequence.current;
    setCohortError(null);
    try {
      const normalized = normalizeWritingQueueCohorts(await getAdminCohorts({ isActive: true })) as { rows: QueueCohort[]; malformedCount: number } | null;
      if (requestId !== cohortSequence.current || profileId.current !== account) return;
      if (!normalized) throw new Error('Danh sách lớp không đúng định dạng.');
      setCohortSnapshot({ account, rows: normalized.rows, malformed: normalized.malformedCount });
    } catch (caught) {
      if (requestId === cohortSequence.current && profileId.current === account) setCohortError(messageOf(caught));
    }
  }, [profile.id]);

  useEffect(() => {
    setConfirm(null);
    setBusyId(null);
    mutationAccount.current = '';
    mutationSequence.current += 1;
    setBanner(null);
    setSelected(new Set());
  }, [profile.id]);

  useEffect(() => {
    setConfirm(null);
    setSelected(new Set());
    void loadQueue(filters);
  }, [viewKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const nextQuery = query.trim().slice(0, 100);
    if (nextQuery === filters.query) return;
    const timer = window.setTimeout(() => {
      setBanner(null);
      const search = writingQueueSearch({ ...filters, query: nextQuery, page: 1 });
      router.push(`/admin/writing/queue${search ? `?${search}` : ''}`, { scroll: false });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [filters, query, router]);

  useEffect(() => { setQuery(filters.query); }, [filters.query]);

  useEffect(() => {
    setCohortSnapshot(null);
    void loadCohorts();
    return () => { cohortSequence.current += 1; };
  }, [profile.id, loadCohorts]);

  useEffect(() => { setSelected(new Set()); }, [filters.overdue]);

  useEffect(() => {
    if (!shouldPollWritingQueue(filters)) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && mutationAccount.current !== profile.id) void loadQueue(filters, true);
    }, GRADING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [filters, loadQueue]);

  // The page endpoint (or the bounded legacy adapter) already applied overdue
  // before pagination. Re-filtering with the device clock can contradict the
  // server's exact total and hide a valid row when that clock is behind.
  const visibleRows = rows;
  const total = hasSnapshot ? snapshot?.total || 0 : 0;
  const totalComplete = hasSnapshot && snapshot?.totalComplete === true;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = totalComplete ? Math.min(page, pageCount) : page;
  const pageRows = visibleRows;
  const bulkable = filters.lane === 'reviewed';
  const selectedVisible = pageRows.filter((row) => selected.has(row.id));
  const allSelected = bulkable && pageRows.length > 0 && selectedVisible.length === pageRows.length;
  const stale = Boolean(loadError && hasSnapshot);
  const malformed = hasSnapshot ? snapshot?.malformed || 0 : 0;
  const activeLane = LANES.find((lane) => lane.id === filters.lane)!;
  const selectedCohortKnown = !filters.cohortId || cohorts.some((cohort) => cohort.id === filters.cohortId);

  useEffect(() => { setSelected(new Set()); }, [filters.cohortId, filters.lane, filters.overdue, filters.queueStatus, filters.query]);
  const changePage = (next: number, correction = false) => {
    const safe = Math.max(1, next);
    const search = writingQueueSearch({ ...filters, page: safe });
    const destination = `/admin/writing/queue${search ? `?${search}` : ''}`;
    if (correction) router.replace(destination, { scroll: false });
    else router.push(destination, { scroll: false });
  };
  useEffect(() => { if (totalComplete && page > pageCount) changePage(pageCount, true); }, [totalComplete, page, pageCount]); // eslint-disable-line react-hooks/exhaustive-deps

  const navigate = (next: QueueFilters) => {
    if (busyId) return;
    setBanner(null);
    const search = writingQueueSearch({ ...next, page: 1 });
    router.push(`/admin/writing/queue${search ? `?${search}` : ''}`, { scroll: false });
  };

  const setLane = (lane: QueueLane) => navigate({ ...filters, lane, overdue: false });
  const setCohort = (cohortId: string) => navigate({ ...filters, cohortId });
  const setOverdue = (overdue: boolean) => navigate({ ...filters, overdue });
  const setStatusFilter = (queueStatus: string) => navigate({ ...filters, queueStatus: queueStatus === 'all' ? '' : queueStatus });

  const openRow = (row: QueueRow) => {
    if (busyId) return;
    const live = (row.status === 'pending' && !row.gradingSkippedAt) || row.status === 'grading';
    if (!live) {
      try {
        const ids = visibleRows.map((item) => item.id);
        sessionStorage.setItem(QUEUE_KEY, JSON.stringify({ accountId: profile.id, contextKey: writingQueueSearch(filters), ids, i: ids.indexOf(row.id) }));
      } catch { /* grade workspace falls back to a single essay */ }
    }
    window.location.href = writingQueueDestination(row, filters);
  };

  const toggleOne = (id: string, on: boolean) => setSelected((previous) => {
    const next = new Set(previous);
    if (on) next.add(id); else next.delete(id);
    return next;
  });
  const toggleAll = (on: boolean) => setSelected((previous) => {
    const next = new Set(previous);
    for (const row of pageRows) { if (on) next.add(row.id); else next.delete(row.id); }
    return next;
  });

  const runMutation = async () => {
    const action = confirm;
    const account = profile.id;
    if (!action || mutationAccount.current === account) return;
    const view = viewKey;
    const operationId = ++mutationSequence.current;
    mutationAccount.current = account;
    setBusyId(action.kind === 'deliver' ? 'bulk' : action.row.id);
    setBanner(null);
    try {
      if (action.kind === 'deliver') {
        const result = normalizeBulkDelivery(
          await window.api.post<unknown>('/admin/writing/essays/bulk-mark-delivered', { essay_ids: action.ids }),
          action.ids,
        ) as { delivered: string[]; skipped: { id: string }[] } | null;
        if (!result) throw new Error('Máy chủ không xác nhận đầy đủ kết quả trả bài.');
        const canonical = await loadQueue(filters, true);
        if (!canonical) throw new Error('Yêu cầu đã được tiếp nhận nhưng chưa đọc lại được trạng thái mới nhất. Hãy tải lại trước khi thao tác tiếp.');
        const stillReviewed = canonical.filter((row) => result.delivered.includes(row.id));
        if (stillReviewed.length) throw new Error(`${stillReviewed.length} bài vẫn còn ở mục Chờ trả sau khi đọc lại. Chưa thể xác nhận hoàn tất.`);
        if (currentViewKey.current === view) {
          setSelected(new Set());
          setBanner({ kind: result.skipped.length ? 'error' : 'success', text: result.skipped.length
            ? `Đã trả ${result.delivered.length} bài; ${result.skipped.length} bài bị hệ thống bỏ qua vì không còn ở trạng thái đã duyệt.`
            : `Đã trả ${result.delivered.length} bài và đồng bộ lại từ máy chủ.` });
        }
      } else if (action.kind === 'grade') {
        const acknowledged = normalizeStartGrading(
          await window.api.post<unknown>(`/admin/writing/essays/${encodeURIComponent(action.row.id)}/start-grading`, { grading_tier: 'standard' }),
          action.row.id,
        );
        if (!acknowledged) throw new Error('Máy chủ không xác nhận đúng bài đã đưa vào hàng chấm.');
        const canonical = normalizeWritingQueueStatusReadback(
          await window.api.get<unknown>(`/admin/writing/essays/${encodeURIComponent(action.row.id)}/status`),
          action.row.id,
        );
        if (!canonical || !['grading', 'graded', 'reviewed', 'delivered'].includes(canonical.status)) throw new Error('Đã gửi yêu cầu nhưng chưa xác minh được bài đã rời trạng thái Chờ chấm.');
        if (!await loadQueue(filters, true)) throw new Error('Đã xác minh bài chuyển trạng thái nhưng chưa làm mới được bộ lọc hiện tại. Hãy tải lại trước khi thao tác tiếp.');
        if (currentViewKey.current === view) setBanner({ kind: 'success', text: 'Đã đưa bài vào hàng chấm và đồng bộ lại từ máy chủ.' });
      } else {
        const acknowledged = normalizeSkipGrading(
          await window.api.post<unknown>(`/admin/mock-exams/writing/essays/${encodeURIComponent(action.row.id)}/skip-grading`, {}),
          action.row.id,
        );
        if (!acknowledged) throw new Error('Máy chủ không xác nhận đúng bài được bỏ qua.');
        const canonical = await loadQueue(filters, true);
        const current = canonical?.find((row) => row.id === action.row.id);
        if (!canonical || !current?.gradingSkippedAt) throw new Error('Đã gửi yêu cầu nhưng chưa xác minh được dấu bỏ qua chấm từ máy chủ.');
        if (currentViewKey.current === view) setBanner({ kind: 'success', text: 'Đã bỏ qua chấm bài ngắn và đồng bộ lại từ máy chủ.' });
      }
      if (profileId.current !== account || mutationSequence.current !== operationId) return;
      if (currentViewKey.current === view) setConfirm(null);
    } catch (caught) {
      if (profileId.current !== account || currentViewKey.current !== view || mutationSequence.current !== operationId) return;
      const errText = messageOf(caught);
      // The `try` above throws plain Errors only AFTER the POST answered; a failed
      // POST is an API error (carries `status`) or a fetch TypeError/AbortError.
      const isPostSubmitReadbackError = caught instanceof Error && caught.name === 'Error' && !('status' in caught);
      if (action.kind === 'deliver' && !isPostSubmitReadbackError) {
        const reloaded = await loadQueue(filters, true);
        if (profileId.current !== account || currentViewKey.current !== view || mutationSequence.current !== operationId) return;
        const pageMeta = lastLoadedPageRef.current?.key === view && reloaded ? lastLoadedPageRef.current.normalized : null;
        const summary = summarizePartialBulkDeliverFailure({
          requestedIds: action.ids,
          reloadedPage: pageMeta,
          isReviewedView: filters.lane === 'reviewed',
          isPageOne: page === 1,
          errorText: errText,
        });
        if (summary.remainingIds !== null) setSelected(new Set(summary.remainingIds));
        if (summary.closeConfirm) setConfirm(null);
        setBanner({ kind: 'error', text: summary.text });
        return;
      }
      setBanner({ kind: 'error', text: errText });
    } finally {
      if (mutationSequence.current === operationId && mutationAccount.current === account) mutationAccount.current = '';
      if (profileId.current === account && mutationSequence.current === operationId) setBusyId(null);
    }
  };

  const confirmCopy = confirm?.kind === 'deliver'
    ? { title: `Trả ${confirm.ids.length} bài cho học viên?`, description: 'Chỉ bài vẫn ở trạng thái Chờ trả mới được phát hành. Hệ thống sẽ kiểm lại từng bài và màn hình sẽ đọc lại trạng thái sau thao tác.', button: 'Trả bài đã chọn' }
    : confirm?.kind === 'skip'
      ? { title: 'Bỏ qua chấm bài Writing này?', description: 'Học viên vẫn nhận band Writing do giám khảo nhập nhưng không có bài chữa cho phần này. Chỉ bài Mock pending và dưới mức từ tối thiểu mới được phép bỏ qua.', button: 'Bỏ qua chấm' }
      : { title: 'Đưa bài vào hàng chấm?', description: 'Thao tác này bắt đầu một lượt chấm AI tiêu chuẩn. Với bài ngắn, đây là quyết định chấm dù chưa đạt số từ IELTS tối thiểu.', button: 'Bắt đầu chấm' };

  // The `awq-*` classes carry no styles; tooling/verify-admin-writing-queue-flow.mjs finds blocks by them.
  return <AdminV2Page className={cx('awq-shell', filters.embed && styles.embedded)}>
    {!filters.embed && <AdminV2Header
      eyebrow="Writing · Quality control"
      title="Hàng chờ chấm"
      subtitle="Điều phối từng bài từ AI grading đến review và phát hành — không trộn bài Mock vào hàng thường."
      actions={<Link className={cx(adminV2Styles.actionLink, styles.hubLink)} href="/admin/writing">Writing workspace <span aria-hidden="true">↗</span></Link>}
    />}

    <AdminV2StatusBanner banner={banner} />
    {loadError && <Notice kind="error" title={stale ? 'Đang hiển thị snapshot gần nhất.' : 'Không tải được hàng chờ.'} action={<Button variant="secondary" size="sm" onClick={() => void loadQueue(filters)}>Tải lại</Button>}>{loadError}</Notice>}
    {hasSnapshot && !totalComplete && <Notice kind="warning" live="status" title="Số lượng chưa đầy đủ.">Máy chủ đang dùng danh sách tương thích có giới hạn. Bộ lọc hiện tại vẫn được áp dụng cho dữ liệu đã đọc; hãy tải lại để có tổng chính xác.</Notice>}
    {cohortError && <Notice kind="warning" title="Không đọc được danh sách lớp." action={<Button variant="secondary" size="sm" onClick={() => void loadCohorts()}>Thử lại</Button>}>Bộ lọc lớp có thể thiếu dữ liệu: {cohortError}</Notice>}
    {(malformed > 0 || (cohortSnapshot?.account === profile.id && cohortSnapshot.malformed > 0)) && <Notice kind="warning" title="Dữ liệu chưa đầy đủ.">{malformed > 0 ? `${malformed} bài sai định dạng đã được loại khỏi bảng. ` : ''}{cohortSnapshot?.malformed ? `${cohortSnapshot.malformed} lớp sai định dạng đã được loại khỏi bộ lọc.` : ''}</Notice>}

    {!filters.embed && <nav className={cx('awq-lanes', styles.lanes)} aria-label="Luồng trạng thái Writing">
      {LANES.map((lane) => <button key={lane.id} type="button" disabled={Boolean(busyId)} aria-current={lane.id === filters.lane ? 'page' : undefined} onClick={() => setLane(lane.id)}><strong>{lane.label}</strong><span>{lane.description}</span></button>)}
    </nav>}

    <section className={adminV2Styles.section} aria-labelledby="awq-workspace-title">
      <header className={adminV2Styles.sectionHead}>
        <div><p className={adminV2Styles.eyebrow}>Đang xem</p><h2 id="awq-workspace-title" className={adminV2Styles.sectionTitle}>{activeLane.label}</h2><p className={adminV2Styles.muted}>{activeLane.description}{shouldPollWritingQueue(filters) ? ' · tự làm mới mỗi 8 giây khi tab đang mở' : ''}</p></div>
        <div className={cx('awq-count', styles.count)}><strong>{totalComplete ? total : '—'}</strong><span>{totalComplete ? (filters.overdue ? 'bài quá hạn' : 'bài khớp bộ lọc') : 'tổng chưa xác nhận'}</span></div>
      </header>

      <div className={cx('awq-toolbar', styles.toolbar)}>
        <label className={cx(styles.field, styles.search)}><span>Tìm học viên</span><input className={styles.control} type="search" maxLength={100} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Tên hoặc mã học viên…" /></label>
        <label className={styles.field}><span>Lớp học</span><select className={styles.control} value={filters.cohortId} onChange={(event) => setCohort(event.target.value)} disabled={Boolean(busyId || (cohortError && !cohorts.length))}><option value="">Tất cả lớp</option>{!selectedCohortKnown && <option value={filters.cohortId}>Lớp không còn trong danh mục · {filters.cohortId}</option>}{cohorts.map((cohort) => <option key={cohort.id} value={cohort.id}>{cohort.name}</option>)}</select></label>
        {filters.lane === 'mock' && <label className={styles.field}><span>Trạng thái</span><select className={styles.control} value={filters.queueStatus || 'all'} onChange={(event) => setStatusFilter(event.target.value)}><option value="all">Tất cả</option>{Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
        {filters.lane !== 'mock' && <label className={styles.field}><span>Nguồn bài</span><select className={styles.control} aria-label="Lọc nguồn bài" value={filters.selfPractice || 'all'} disabled={Boolean(busyId)} onChange={(event) => navigate({ ...filters, selfPractice: event.target.value as QueueFilters['selfPractice'] })}><option value="all">Tất cả</option><option value="only">Chỉ tự luyện</option><option value="exclude">Chỉ bài giao</option></select></label>}
        <label className={cx('awq-overdue', styles.overdue)}><input type="checkbox" checked={filters.overdue} disabled={Boolean(busyId)} onChange={(event) => setOverdue(event.target.checked)} /><span><strong>Chỉ bài quá hạn</strong><small>Đã quá hạn, chưa trả bài</small></span></label>
        <Button variant="secondary" disabled={Boolean(loading || busyId)} onClick={() => void loadQueue(filters)}>{loading ? 'Đang tải…' : 'Làm mới'}</Button>
      </div>

      {bulkable && selected.size > 0 && <div className={styles.bulk}><span aria-live="polite"><strong>{selected.size} bài đã chọn</strong><small>Hệ thống sẽ kiểm lại trạng thái từng bài.</small></span><Button disabled={Boolean(busyId)} onClick={() => setConfirm({ kind: 'deliver', ids: [...selected] })}>Trả bài đã chọn</Button></div>}
      {loading && !hasSnapshot && <PageState kind="loading" title="Đang tải hàng chờ… Đang đọc bài viết từ máy chủ." />}
      {!loading && !hasSnapshot && loadError && <PageState kind="error" title="Chưa có dữ liệu để hiển thị" body="Khắc phục lỗi phía trên rồi thử tải lại." />}
      {hasSnapshot && !visibleRows.length && <PageState kind="empty" title={totalComplete ? 'Mục này đang trống' : 'Chưa thấy bài trong phần dữ liệu đã đọc'} body={totalComplete ? (filters.overdue ? 'Không có bài quá hạn trong phạm vi đã chọn.' : 'Không có bài nào khớp lớp và trạng thái hiện tại.') : 'Trang yêu cầu có thể nằm ngoài danh sách tương thích. Giữ nguyên trang để thử lại khi máy chủ mới sẵn sàng.'} />}

      {hasSnapshot && visibleRows.length > 0 && <div className={cx(adminV2Styles.tableWrap, styles.tableWrap)}>
        <table className={cx('awq-table', adminV2Styles.table, styles.table)}>
          <thead><tr>
            {bulkable && <th className={styles.check}><input type="checkbox" aria-label="Chọn tất cả bài đang hiển thị" checked={allSelected} onChange={(event) => toggleAll(event.target.checked)} /></th>}
            <th>Học viên</th><th>Task</th><th>Trạng thái</th><th>Band</th><th>Đã nộp</th><th>Hạn trả</th><th>Thao tác</th>
          </tr></thead>
          <tbody>{pageRows.map((row) => {
            const overdue = filters.overdue || isWritingEssayOverdue(row);
            const minimum = writingMockMinimum(row.taskType);
            const short = row.wordCount < minimum;
            return <tr key={row.id} className={overdue ? styles.overdueRow : undefined}>
              {bulkable && <td className={styles.check} data-label="Chọn"><input type="checkbox" aria-label={`Chọn bài của ${row.studentName || row.studentCode || 'học viên không rõ'}`} checked={selected.has(row.id)} onChange={(event) => toggleOne(row.id, event.target.checked)} /></td>}
              <td data-label="Học viên"><div className={styles.student}><strong>{row.studentName || 'Không rõ học viên'}</strong><span>{row.studentCode || row.studentId || 'Không có mã'}</span></div></td>
              <td data-label="Task"><div><strong>{taskLabel(row.taskType)}</strong><RowBadges row={row} mock={filters.lane === 'mock'} /></div></td>
              <td data-label="Trạng thái"><div><StatusPill status={row.status} />{row.gradingSkippedAt && <small>Đã bỏ qua chấm</small>}{row.status === 'failed' && row.errorMessage && <small className={styles.errorCopy}>{row.errorMessage}</small>}</div></td>
              <td data-label="Band"><strong className={styles.band}>{row.band == null ? '—' : row.band.toFixed(1)}</strong></td>
              <td data-label="Đã nộp"><div><span>{ageLabel(row.createdAt)}</span><small>{formatDate(row.createdAt)}</small></div></td>
              <td data-label="Hạn trả"><span className={overdue ? cx('awq-deadline', styles.deadline) : undefined}>{formatDate(row.deadline)}{overdue ? ' · Quá hạn' : ''}</span></td>
              <td data-label="Thao tác"><div className={styles.actions}>
                {filters.lane === 'mock' && row.status === 'pending' && !row.gradingSkippedAt && <>
                  <Button size="sm" disabled={Boolean(busyId)} onClick={() => setConfirm({ kind: 'grade', row })}>{short ? 'Chấm dù ngắn' : 'Bắt đầu chấm'}</Button>
                  {short && <Button variant="secondary" size="sm" disabled={Boolean(busyId)} onClick={() => setConfirm({ kind: 'skip', row })}>Bỏ qua</Button>}
                </>}
                <Button variant="secondary" size="sm" disabled={Boolean(busyId)} onClick={() => openRow(row)}>{(row.status === 'pending' && !row.gradingSkippedAt) || row.status === 'grading' ? 'Xem tiến trình' : 'Mở bài'}</Button>
              </div></td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
      {hasSnapshot && (visibleRows.length > 0 || !totalComplete && page > 1) && <div className={styles.pager} role="group" aria-label="Phân trang hàng chờ"><span>{totalComplete ? `Hiển thị ${(currentPage - 1) * pageSize + 1}–${Math.min(currentPage * pageSize, total)} / ${total} bài` : `Trang ${page} · tổng chưa xác nhận`}</span><label><span>Số dòng</span><select className={styles.control} value={pageSize} onChange={(event) => { setBanner(null); navigate({ ...filters, pageSize: Number(event.target.value) }); }}><option value={25}>25</option><option value={50}>50</option></select></label><div><Button variant="secondary" size="sm" onClick={() => { setBanner(null); changePage(page - 1); }} disabled={page === 1}>Trang trước</Button><span>Trang {page}{totalComplete ? `/${pageCount}` : ''}</span><Button variant="secondary" size="sm" onClick={() => { setBanner(null); changePage(page + 1); }} disabled={totalComplete ? page === pageCount : rows.length < pageSize}>Trang sau</Button></div></div>}
    </section>

    <AdminV2Dialog open={Boolean(confirm && hasSnapshot)} size="md" title={confirmCopy.title} busy={Boolean(busyId)} onClose={() => setConfirm(null)} actions={<>
      <Button variant="secondary" disabled={Boolean(busyId)} onClick={() => setConfirm(null)}>Hủy</Button>
      <Button disabled={Boolean(busyId)} onClick={() => void runMutation()}>{busyId ? 'Đang xử lý…' : confirmCopy.button}</Button>
    </>}><p>{confirmCopy.description}</p></AdminV2Dialog>
  </AdminV2Page>;
}
