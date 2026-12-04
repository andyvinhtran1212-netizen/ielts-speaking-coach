'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { getAdminCohorts } from '@/lib/admin-cohorts-api';
import { getAdminWritingQueuePage } from '@/lib/admin-writing-queue-api';
import { Dialog, messageOf, StatusBanner } from '@/components/admin-directory-ui';
import { instructorReconcilePath, normalizeInstructorQueue } from '@/lib/admin-writing-instructor-queue-model.mjs';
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
  writingMockMinimum,
  writingQueueApiQuery,
  writingQueueDestination,
  writingQueueFetchKey,
  writingQueueSearch,
} from '@/lib/admin-writing-queue-model.mjs';

import type { QueueBanner, QueueCohort, QueueConfirm, QueueFilters, QueueLane, QueueRow } from './admin-writing-queue-types';

const LANES: { id: string; lane: QueueLane; aiFailed?: boolean; label: string; description: string }[] = [
  { id: 'graded', lane: 'graded', label: 'Cần duyệt', description: 'Chờ giáo viên kiểm tra' },
  { id: 'grading', lane: 'grading', label: 'Đang chấm', description: 'AI đang xử lý' },
  { id: 'reviewed', lane: 'reviewed', label: 'Chờ trả', description: 'Đã duyệt, chưa trả' },
  { id: 'ai_failed', lane: 'all', aiFailed: true, label: 'AI lỗi', description: 'Lọc bài chấm AI lỗi' },
  { id: 'delivered', lane: 'delivered', label: 'Đã trả', description: 'Học viên đã nhận' },
  { id: 'all', lane: 'all', label: 'Tất cả', description: 'Toàn bộ bài thường' },
  { id: 'mock', lane: 'mock', label: 'Thi thử', description: 'Bài Writing thi thử' },
];
const TASK_LABELS: Record<string, string> = { task1_academic: 'Task 1 · Academic', task1_general: 'Task 1 · General', task2: 'Task 2' };
const STATUS_LABELS: Record<string, string> = { pending: 'Chờ chấm', grading: 'Đang chấm', graded: 'Cần duyệt', reviewed: 'Chờ trả', delivered: 'Đã trả', failed: 'Chấm lỗi' };
const REVIEW_VIEW_LABELS: Record<string, string> = {
  all_active: 'Hàng review đang xử lý',
  queued: 'Chờ nhận chấm',
  my_claims: 'Bài bạn đang giữ',
  delivered: 'Đã trả qua hàng review',
};
const GRADING_POLL_MS = 8000;
const QUEUE_KEY = 'gradeQueue';

function formatDate(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Không rõ' : new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' }).format(date);
}

function vnTodayIso() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function formatLessonDay(value: string | null) {
  if (!value) return 'Chưa có lịch';
  if (value === vnTodayIso()) return 'Hôm nay';
  const [y, m, d] = value.split('-');
  return y && m && d ? `${d}/${m}` : value;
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
  return <span className={`awq-status is-${status}`}>{statusLabel(status)}</span>;
}

function RowBadges({ row, mock }: { row: QueueRow; mock: boolean }) {
  const minimum = writingMockMinimum(row.taskType);
  const short = row.wordCount < minimum;
  return <div className="awq-badges">
    {row.analysisLevel != null && <span title="Cấp độ phân tích AI">L{row.analysisLevel}</span>}
    {row.task1ImageMissing && <span className="is-warning" title="Task 1 được chấm khi thiếu hình đề">Thiếu hình</span>}
    {mock && <span className={short ? 'is-warning' : ''} title={`Tối thiểu ${minimum} từ`}>{row.wordCount} từ{short ? ` / ${minimum}` : ''}</span>}
  </div>;
}

export function AdminWritingQueue() {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const filters = useMemo(() => {
    const rawSort = params?.has('sort') ? params.get('sort') || 'recent' : 'next_lesson';
    return normalizeWritingQueueFilters({
      status: params?.has('status') ? params.get('status') : undefined,
      cohort_id: params?.get('cohort_id') || '',
      mock_exam_id: params?.get('mock_exam_id') || '',
      ai_failed: params?.get('ai_failed') || '',
      review_view: params?.get('review_view') || '',
      sort: rawSort,
      overdue: params?.get('overdue') || '',
      mocklane: params?.get('mocklane') || '',
      embed: params?.get('embed') || '',
      queue_status: params?.get('queue_status') || '',
      q: params?.get('q') || '',
      page: params?.get('page') || '',
      page_size: params?.get('page_size') || '',
    }) as QueueFilters;
  }, [params]);
  const fetchKey = writingQueueFetchKey(filters);
  const keyedFetch = `${profile.id}\u0000${fetchKey}`;
  const currentViewKey = useRef('');
  const [snapshot, setSnapshot] = useState<{
    key: string; rows: QueueRow[]; malformed: number; returned: number;
    total: number; totalComplete: boolean; remaining: number; remainingTodayClasses: number;
  } | null>(null);
  const [cohortSnapshot, setCohortSnapshot] = useState<{ account: string; rows: QueueCohort[]; malformed: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cohortError, setCohortError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [banner, setBanner] = useState<QueueBanner>(null);
  const [confirm, setConfirm] = useState<QueueConfirm>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [unconfirmedIds, setUnconfirmedIds] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState(filters.query);
  const page = filters.page;
  const pageSize = filters.pageSize;
  const queueSequences = useRef(new Map<string, number>());
  const cohortSequence = useRef(0);
  const mutationAccount = useRef('');
  const mutationSequence = useRef(0);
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
      }))) as {
        rows: QueueRow[]; malformedCount: number; returnedCount: number;
        total: number; totalComplete: boolean; limit: number; offset: number;
        remaining: number; remainingTodayClasses: number;
      } | null;
      if (requestId !== queueSequences.current.get(key) || profileId.current !== account) return null;
      if (!normalized) throw new Error('Danh sách bài viết không đúng định dạng.');
      if (isCurrentView()) {
        setSnapshot({
          key, rows: normalized.rows, malformed: normalized.malformedCount,
          returned: normalized.returnedCount, total: normalized.total,
          totalComplete: normalized.totalComplete,
          remaining: normalized.remaining, remainingTodayClasses: normalized.remainingTodayClasses,
        });
        setSelected(new Set());
        setUnconfirmedIds(new Set());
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

  // The page endpoint already applied overdue before pagination.
  const visibleRows = rows;
  const total = hasSnapshot ? snapshot?.total || 0 : 0;
  const totalComplete = hasSnapshot && snapshot?.totalComplete === true;
  const remaining = hasSnapshot ? snapshot?.remaining || 0 : 0;
  const remainingTodayClasses = hasSnapshot ? snapshot?.remainingTodayClasses || 0 : 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = totalComplete ? Math.min(page, pageCount) : page;
  const pageRows = visibleRows;
  // FR-069: Mock essays never expose bulk/manual deliver controls.
  const bulkable = filters.lane === 'reviewed';
  const selectableRows = bulkable ? pageRows.filter((row) => !row.sittingId) : [];
  const selectedVisible = selectableRows.filter((row) => selected.has(row.id));
  const allSelected = bulkable && selectableRows.length > 0 && selectedVisible.length === selectableRows.length;
  const stale = Boolean(loadError && hasSnapshot);
  const malformed = hasSnapshot ? snapshot?.malformed || 0 : 0;
  const activeTab = LANES.find((item) => (filters.aiFailed ? item.id === 'ai_failed' : !item.aiFailed && item.lane === filters.lane)) || LANES[0];
  const selectedCohortKnown = !filters.cohortId || cohorts.some((cohort) => cohort.id === filters.cohortId);

  useEffect(() => { setSelected(new Set()); }, [filters.cohortId, filters.mockExamId, filters.lane, filters.aiFailed, filters.reviewView, filters.sort, filters.overdue, filters.queueStatus, filters.query]);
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

  const setFilterTab = (item: typeof LANES[number]) => navigate({
    ...filters,
    lane: item.lane,
    mockExamId: item.lane === 'mock' ? filters.mockExamId : '',
    queueStatus: item.lane === 'mock' ? filters.queueStatus : '',
    aiFailed: Boolean(item.aiFailed),
    reviewView: '',
    overdue: false,
  });
  const setCohort = (cohortId: string) => navigate({ ...filters, cohortId });
  const setSort = (sort: string) => navigate({ ...filters, sort });
  const setReviewView = (reviewView: string) => {
    if (!reviewView) {
      navigate({ ...filters, reviewView: '' });
      return;
    }
    if (filters.lane === 'mock') {
      navigate({
        ...filters,
        reviewView,
        queueStatus: reviewView === 'delivered' && !filters.queueStatus ? 'delivered' : filters.queueStatus,
      });
      return;
    }
    navigate({
      ...filters,
      lane: reviewView === 'delivered' ? 'delivered' : 'all',
      aiFailed: false,
      reviewView,
    });
  };
  const setOverdue = (overdue: boolean) => navigate({ ...filters, overdue });
  const setStatusFilter = (queueStatus: string) => navigate({ ...filters, queueStatus: queueStatus === 'all' ? '' : queueStatus });

  const openRow = (row: QueueRow) => {
    if (busyId) return;
    const live = (row.status === 'pending' && !row.gradingSkippedAt) || row.status === 'grading';
    if (!live) {
      try {
        const ids = visibleRows.map((item) => item.id);
        sessionStorage.setItem(QUEUE_KEY, JSON.stringify({
          accountId: profile.id,
          contextKey: writingQueueSearch(filters),
          ids,
          i: ids.indexOf(row.id),
          remaining,
          remainingTodayClasses,
        }));
      } catch { /* grade view falls back to a single essay */ }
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
    for (const row of selectableRows) { if (on) next.add(row.id); else next.delete(row.id); }
    return next;
  });

  const handleReviewClaim = async (row: QueueRow, action: 'claim' | 'release') => {
    const account = profile.id;
    if (!row.review || !account || mutationAccount.current === account) return;
    const view = viewKey;
    const operationId = ++mutationSequence.current;
    mutationAccount.current = account;
    setBusyId(row.id);
    setBanner(null);
    const markRowUnconfirmed = () => {
      if (profileId.current === account && currentViewKey.current === view) {
        setUnconfirmedIds((prev) => {
          const next = new Set(prev);
          next.add(row.id);
          return next;
        });
      }
    };
    try {
      let postError: unknown = null;
      try {
        await window.api.post<unknown>(`/admin/instructor/reviews/${encodeURIComponent(row.review.id)}/${action}`, {});
      } catch (caught) {
        postError = caught;
      }
      let reconciled: { rows: { review: { id: string; status: string; claimedBy: string | null } }[] } | null = null;
      try {
        reconciled = normalizeInstructorQueue(
          await window.api.get<unknown>(instructorReconcilePath({ essayId: row.id })),
        ) as { rows: { review: { id: string; status: string; claimedBy: string | null } }[] } | null;
      } catch {
        reconciled = null;
      }
      const canonical = reconciled?.rows.find((item) => item.review.id === row.review?.id);
      if (!reconciled || !canonical) {
        markRowUnconfirmed();
        if (postError !== null) throw postError;
        throw new Error('Yêu cầu đã được tiếp nhận nhưng chưa đọc lại được trạng thái từ máy chủ. Hãy tải lại trước khi thao tác tiếp.');
      }
      const confirmed = action === 'claim'
        ? canonical.review.status === 'claimed' && canonical.review.claimedBy === account
        : canonical.review.status === 'queued' && !canonical.review.claimedBy;
      if (!confirmed) {
        const refreshed = await loadQueue(filters, true);
        const refreshedRow = refreshed?.find((item) => item.id === row.id);
        const stillContradicts = Boolean(
          refreshedRow?.review
          && (refreshedRow.review.status !== canonical.review.status
            || refreshedRow.review.claimedBy !== canonical.review.claimedBy),
        );
        if (profileId.current === account && currentViewKey.current === view && (!refreshed || stillContradicts)) {
          markRowUnconfirmed();
        }
        if (postError !== null) throw postError;
        if (!refreshed) {
          throw new Error('Đã cập nhật trạng thái khác trên máy chủ nhưng chưa làm mới được danh sách hàng chờ. Hãy tải lại trước khi thao tác tiếp.');
        }
        throw new Error(action === 'claim'
          ? 'Đã tải lại từ máy chủ nhưng chưa xác nhận quyền nhận chấm thuộc tài khoản hiện tại.'
          : 'Đã tải lại từ máy chủ nhưng chưa xác nhận bài đã được thả về hàng chờ.');
      }
      const refreshed = await loadQueue(filters, true);
      if (!refreshed) {
        if (profileId.current === account && currentViewKey.current === view && mutationSequence.current === operationId) {
          markRowUnconfirmed();
          setBanner({
            kind: 'error',
            text: 'Đã cập nhật trên máy chủ nhưng chưa làm mới được danh sách hàng chờ. Hãy tải lại trước khi thao tác tiếp.',
          });
        }
        return;
      }
      if (profileId.current === account && currentViewKey.current === view && mutationSequence.current === operationId) {
        setBanner({
          kind: 'success',
          text: action === 'claim' ? 'Đã nhận chấm bài này.' : 'Đã trả bài về hàng chờ.',
        });
      }
    } catch (caught) {
      if (profileId.current === account && currentViewKey.current === view && mutationSequence.current === operationId) {
        setBanner({ kind: 'error', text: messageOf(caught) });
      }
    } finally {
      if (mutationSequence.current === operationId && mutationAccount.current === account) {
        mutationAccount.current = '';
      }
      if (profileId.current === account && mutationSequence.current === operationId) {
        setBusyId(null);
      }
    }
  };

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
        const loaded = await loadQueue(filters, true);
        if (!loaded) throw new Error('Yêu cầu đã được tiếp nhận nhưng chưa đọc lại được trạng thái từ máy chủ. Hãy tải lại trước khi thao tác tiếp.');
        const stillReviewed = loaded.filter((row) => result.delivered.includes(row.id));
        if (stillReviewed.length) throw new Error(`${stillReviewed.length} bài vẫn còn ở mục Chờ trả sau khi đọc lại. Chưa thể xác nhận hoàn tất.`);
        if (currentViewKey.current === view) {
          setSelected(new Set());
          setBanner({ kind: result.skipped.length ? 'error' : 'success', text: result.skipped.length
            ? `Đã trả ${result.delivered.length} bài; ${result.skipped.length} bài bị máy chủ bỏ qua vì không còn ở trạng thái đã duyệt.`
            : `Đã trả ${result.delivered.length} bài và đồng bộ lại từ máy chủ.` });
        }
      } else if (action.kind === 'grade') {
        const acknowledged = normalizeStartGrading(
          await window.api.post<unknown>(`/admin/writing/essays/${encodeURIComponent(action.row.id)}/start-grading`, { grading_tier: 'standard' }),
          action.row.id,
        );
        if (!acknowledged) throw new Error('Máy chủ không xác nhận đúng bài đã đưa vào hàng chấm.');
        const statusRead = normalizeWritingQueueStatusReadback(
          await window.api.get<unknown>(`/admin/writing/essays/${encodeURIComponent(action.row.id)}/status`),
          action.row.id,
        );
        if (!statusRead || !['grading', 'graded', 'reviewed', 'delivered'].includes(statusRead.status)) throw new Error('Đã gửi yêu cầu nhưng chưa xác minh được bài đã rời trạng thái Chờ chấm.');
        if (!await loadQueue(filters, true)) throw new Error('Đã xác minh bài chuyển trạng thái nhưng chưa làm mới được bộ lọc hiện tại. Hãy tải lại trước khi thao tác tiếp.');
        if (currentViewKey.current === view) setBanner({ kind: 'success', text: 'Đã đưa bài vào hàng chấm và đồng bộ lại từ máy chủ.' });
      } else {
        const acknowledged = normalizeSkipGrading(
          await window.api.post<unknown>(`/admin/mock-exams/writing/essays/${encodeURIComponent(action.row.id)}/skip-grading`, {}),
          action.row.id,
        );
        if (!acknowledged) throw new Error('Máy chủ không xác nhận đúng bài được bỏ qua.');
        const refreshed = await loadQueue(filters, true);
        const current = refreshed?.find((row) => row.id === action.row.id);
        if (!refreshed || !current?.gradingSkippedAt) throw new Error('Đã gửi yêu cầu nhưng chưa xác minh được dấu bỏ qua chấm từ máy chủ.');
        if (currentViewKey.current === view) setBanner({ kind: 'success', text: 'Đã bỏ qua chấm bài ngắn và đồng bộ lại từ máy chủ.' });
      }
      if (profileId.current !== account || mutationSequence.current !== operationId) return;
      if (currentViewKey.current === view) setConfirm(null);
    } catch (caught) {
      if (profileId.current === account && currentViewKey.current === view && mutationSequence.current === operationId) setBanner({ kind: 'error', text: messageOf(caught) });
    } finally {
      if (mutationSequence.current === operationId && mutationAccount.current === account) mutationAccount.current = '';
      if (profileId.current === account && mutationSequence.current === operationId) setBusyId(null);
    }
  };

  const confirmCopy = confirm?.kind === 'deliver'
    ? { title: `Trả ${confirm.ids.length} bài cho học viên?`, description: 'Chỉ bài vẫn ở trạng thái Chờ trả mới được phát hành. Máy chủ sẽ kiểm lại từng bài và màn hình sẽ đọc lại trạng thái sau thao tác.', button: 'Trả bài đã chọn' }
    : confirm?.kind === 'skip'
      ? { title: 'Bỏ qua chấm bài Writing này?', description: 'Học viên vẫn nhận band Writing do giám khảo nhập nhưng không có bài chữa cho phần này. Chỉ bài thi thử pending và dưới mức từ tối thiểu mới được phép bỏ qua.', button: 'Bỏ qua chấm' }
      : { title: 'Đưa bài vào hàng chấm?', description: 'Thao tác này bắt đầu một lượt chấm AI tiêu chuẩn. Với bài ngắn, đây là quyết định chấm dù chưa đạt số từ IELTS tối thiểu.', button: 'Bắt đầu chấm' };

  return <main className={`awq-shell${filters.embed ? ' is-embedded' : ''}`}>
    {!filters.embed && <header className="awq-header">
      <div>
        <p className="awq-eyebrow">Chấm bài · Writing</p>
        <h1>Bài chờ duyệt</h1>
        <p aria-live="polite">
          {hasSnapshot ? `còn ${remaining} bài · ${remainingTodayClasses} bài của lớp học hôm nay` : 'Đang đọc hàng chờ từ máy chủ…'}
        </p>
      </div>
      <Link className="awq-hub-link" href="/admin/writing">Quản lý Writing <span aria-hidden="true">↗</span></Link>
    </header>}

    <StatusBanner banner={banner} />
    {loadError && <div className="awq-warning" role="alert"><strong>{stale ? 'Đang hiển thị snapshot gần nhất.' : 'Không tải được hàng chờ.'}</strong><span>{loadError}</span><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void loadQueue(filters)}>Tải lại</button></div>}
    {hasSnapshot && !totalComplete && <div className="awq-warning" role="status"><strong>Số lượng chưa đầy đủ.</strong><span>Máy chủ đang dùng danh sách tương thích có giới hạn. Bộ lọc hiện tại vẫn được áp dụng cho dữ liệu đã đọc; hãy tải lại để có tổng chính xác.</span></div>}
    {cohortError && <div className="awq-warning" role="alert"><strong>Không đọc được danh sách lớp.</strong><span>Bộ lọc lớp có thể thiếu dữ liệu: {cohortError}</span><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void loadCohorts()}>Thử lại</button></div>}
    {(malformed > 0 || (cohortSnapshot?.account === profile.id && cohortSnapshot.malformed > 0)) && <div className="awq-warning" role="alert"><strong>Dữ liệu chưa đầy đủ.</strong><span>{malformed > 0 ? `${malformed} bài sai định dạng đã được loại khỏi bảng. ` : ''}{cohortSnapshot?.malformed ? `${cohortSnapshot.malformed} lớp sai định dạng đã được loại khỏi bộ lọc.` : ''}</span></div>}

    {!filters.embed && <nav className="awq-lanes" aria-label="Bộ lọc trạng thái Writing">
      {LANES.map((item) => {
        const active = filters.aiFailed ? item.id === 'ai_failed' : !item.aiFailed && item.lane === filters.lane;
        return <button key={item.id} type="button" disabled={Boolean(busyId)} className={active ? 'is-active' : ''} aria-current={active ? 'page' : undefined} onClick={() => setFilterTab(item)}><strong>{item.label}</strong><span>{item.description}</span></button>;
      })}
    </nav>}

    <section className="awq-workspace" aria-labelledby="awq-workspace-title">
      <header className="awq-workspace__head">
        <div><p className="awq-eyebrow">Chế độ xem hiện tại</p><h2 id="awq-workspace-title">{filters.reviewView && REVIEW_VIEW_LABELS[filters.reviewView] ? `${activeTab.label} · ${REVIEW_VIEW_LABELS[filters.reviewView]}` : activeTab.label}</h2><p>{activeTab.description}{shouldPollWritingQueue(filters) ? ' · tự làm mới mỗi 8 giây khi tab đang mở' : ''}</p></div>
        <div className="awq-count"><strong>{totalComplete ? total : '—'}</strong><span>{totalComplete ? (filters.overdue ? 'bài quá hạn' : 'bài khớp bộ lọc') : 'tổng chưa xác nhận'}</span></div>
      </header>

      <div className={`awq-toolbar${filters.embed ? ' is-embedded' : ''}`}>
        <label className="awq-search"><span>Tìm học viên</span><input type="search" maxLength={100} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Tên hoặc mã học viên…" /></label>
        <label><span>Lớp học</span><select value={filters.cohortId} onChange={(event) => setCohort(event.target.value)} disabled={Boolean(busyId || (cohortError && !cohorts.length))}><option value="">Tất cả lớp</option>{!selectedCohortKnown && <option value={filters.cohortId}>Lớp không còn trong danh mục · {filters.cohortId}</option>}{cohorts.map((cohort) => <option key={cohort.id} value={cohort.id}>{cohort.name}</option>)}</select></label>
        <label><span>Sắp xếp</span><select value={filters.sort || 'recent'} onChange={(event) => setSort(event.target.value)} disabled={Boolean(busyId)}><option value="next_lesson">Lớp có buổi học sớm nhất trước</option><option value="recent">Mới nhất</option></select></label>
        <label><span>Phân công chấm</span><select value={filters.reviewView || ''} onChange={(event) => setReviewView(event.target.value)} disabled={Boolean(busyId)}><option value="">Tất cả</option>{Object.entries(REVIEW_VIEW_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        {filters.lane === 'mock' && <label><span>Trạng thái</span><select value={filters.queueStatus || 'all'} onChange={(event) => setStatusFilter(event.target.value)}><option value="all">Tất cả</option>{Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
        <label className="awq-overdue"><input type="checkbox" checked={filters.overdue} disabled={Boolean(busyId)} onChange={(event) => setOverdue(event.target.checked)} /><span><strong>Chỉ bài quá hạn</strong><small>Theo ngưỡng đã cài đặt</small></span></label>
        <button type="button" className="adm-btn-secondary" disabled={Boolean(loading || busyId)} onClick={() => void loadQueue(filters)}>{loading ? 'Đang tải…' : 'Làm mới'}</button>
      </div>

      {bulkable && selected.size > 0 && <div className="awq-bulk"><span aria-live="polite"><strong>{selected.size} bài đã chọn</strong><small>Máy chủ sẽ kiểm lại trạng thái từng bài.</small></span><button className="adm-btn-primary" type="button" disabled={Boolean(busyId)} onClick={() => setConfirm({ kind: 'deliver', ids: [...selected] })}>Trả bài đã chọn</button></div>}
      {loading && !hasSnapshot && <div className="awq-state" role="status"><span className="awq-spinner" aria-hidden="true" /><strong>Đang tải hàng chờ…</strong><span>Đọc danh sách bài viết từ máy chủ.</span></div>}
      {!loading && !hasSnapshot && loadError && <div className="awq-state is-error"><strong>Chưa có dữ liệu để hiển thị</strong><span>Khắc phục lỗi phía trên rồi thử tải lại.</span></div>}
      {hasSnapshot && !visibleRows.length && <div className="awq-state"><strong>{totalComplete ? 'Mục này đang trống' : 'Chưa thấy bài trong phần dữ liệu đã đọc'}</strong><span>{totalComplete ? (filters.overdue ? 'Không có bài quá hạn trong phạm vi đã chọn.' : 'Không có bài nào khớp lớp và trạng thái hiện tại.') : 'Trang yêu cầu có thể nằm ngoài danh sách tương thích. Giữ nguyên trang để thử lại khi máy chủ mới sẵn sàng.'}</span></div>}

      {hasSnapshot && visibleRows.length > 0 && <div className="awq-table-wrap">
        <table className="awq-table">
          <thead><tr>
            {bulkable && <th className="awq-check"><input type="checkbox" aria-label="Chọn tất cả bài đang hiển thị" checked={allSelected} onChange={(event) => toggleAll(event.target.checked)} /></th>}
            <th>Học viên</th><th>Lớp · Buổi kế</th><th>Task</th><th>Trạng thái</th><th>Band</th><th>Chờ duyệt</th><th>Thao tác</th>
          </tr></thead>
          <tbody>{pageRows.map((row) => {
            const overdue = filters.overdue || isWritingEssayOverdue(row);
            const minimum = writingMockMinimum(row.taskType);
            const short = row.wordCount < minimum;
            const isToday = row.nextLessonDate === vnTodayIso();
            const review = row.review;
            const claimedByMe = Boolean(review?.claimedBy && review.claimedBy === profile.id);
            const claimedByOther = Boolean(review?.claimedBy && review.claimedBy !== profile.id);
            return <tr key={row.id} className={overdue ? 'is-overdue' : ''}>
              {bulkable && <td className="awq-check" data-label="Chọn">{!row.sittingId && <input type="checkbox" aria-label={`Chọn bài của ${row.studentName || row.studentCode || 'học viên không rõ'}`} checked={selected.has(row.id)} onChange={(event) => toggleOne(row.id, event.target.checked)} />}</td>}
              <td data-label="Học viên"><div className="awq-student"><strong>{row.studentName || 'Không rõ học viên'}</strong><span>{row.studentCode || row.studentId || 'Không có mã'}</span></div></td>
              <td data-label="Lớp · Buổi kế"><strong>{row.cohort?.name || 'Ngoài lớp'}</strong><span className={isToday ? 'awq-lesson-today' : ''}>{formatLessonDay(row.nextLessonDate)}</span></td>
              <td data-label="Task"><strong>{taskLabel(row.taskType)}</strong><RowBadges row={row} mock={filters.lane === 'mock' || Boolean(row.sittingId)} /></td>
              <td data-label="Trạng thái">
                <StatusPill status={row.status} />
                {review && <span className="awq-hold">{claimedByMe ? 'Bạn đang giữ' : claimedByOther ? `Đang giữ: ${review.claimedByName || 'Giáo viên khác'}` : review.status === 'queued' ? 'Chờ giáo viên nhận' : ''}</span>}
                {row.gradingSkippedAt && <small className="awq-resolved">Đã bỏ qua chấm</small>}
                {row.status === 'failed' && row.errorMessage && <small className="awq-error-copy">{row.errorMessage}</small>}
              </td>
              <td data-label="Band"><strong className="awq-band">{row.band == null ? '—' : row.band.toFixed(1)}</strong></td>
              <td data-label="Chờ duyệt"><span className={overdue ? 'awq-deadline' : ''}>{ageLabel(row.waitedFrom || row.createdAt)}{overdue ? ' · Quá hạn' : ''}</span><small>Nộp {formatDate(row.createdAt)}</small></td>
              <td data-label="Thao tác"><div className="awq-actions">
                {(filters.lane === 'mock' || Boolean(row.sittingId)) && row.status === 'pending' && !row.gradingSkippedAt && <>
                  <button className="adm-btn-primary adm-btn-sm" type="button" disabled={Boolean(busyId)} onClick={() => setConfirm({ kind: 'grade', row })}>{short ? 'Chấm dù ngắn' : 'Bắt đầu chấm'}</button>
                  {short && <button className="adm-btn-secondary adm-btn-sm" type="button" disabled={Boolean(busyId)} onClick={() => setConfirm({ kind: 'skip', row })}>Bỏ qua</button>}
                </>}
                {review && review.status === 'queued' && <button className="adm-btn-secondary adm-btn-sm" type="button" disabled={Boolean(busyId) || unconfirmedIds.has(row.id)} onClick={() => void handleReviewClaim(row, 'claim')}>Nhận chấm</button>}
                {review && claimedByMe && ['claimed', 'edited'].includes(review.status) && <button className="adm-btn-secondary adm-btn-sm" type="button" disabled={Boolean(busyId) || unconfirmedIds.has(row.id)} onClick={() => void handleReviewClaim(row, 'release')}>Thả bài</button>}
                <button className="adm-btn-secondary adm-btn-sm" type="button" disabled={Boolean(busyId)} onClick={() => openRow(row)}>{(row.status === 'pending' && !row.gradingSkippedAt) || row.status === 'grading' ? 'Xem tiến trình' : 'Mở bài'}</button>
              </div></td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
      {hasSnapshot && (visibleRows.length > 0 || !totalComplete && page > 1) && <div className="awq-pagination" aria-label="Phân trang hàng chờ"><span>{totalComplete ? `Hiển thị ${(currentPage - 1) * pageSize + 1}–${Math.min(currentPage * pageSize, total)} / ${total} bài` : `Trang ${page} · tổng chưa xác nhận`}</span><label><span>Số dòng</span><select value={pageSize} onChange={(event) => { setBanner(null); navigate({ ...filters, pageSize: Number(event.target.value) }); }}><option value={25}>25</option><option value={50}>50</option></select></label><div><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => { setBanner(null); changePage(page - 1); }} disabled={page === 1}>Trang trước</button><span>Trang {page}{totalComplete ? `/${pageCount}` : ''}</span><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => { setBanner(null); changePage(page + 1); }} disabled={totalComplete ? page === pageCount : rows.length < pageSize}>Trang sau</button></div></div>}
    </section>

    <Dialog open={Boolean(confirm && hasSnapshot)} title={confirmCopy.title} description={confirmCopy.description} busy={Boolean(busyId)} onClose={() => setConfirm(null)} actions={<>
      <button className="adm-btn-secondary" type="button" disabled={Boolean(busyId)} onClick={() => setConfirm(null)}>Hủy</button>
      <button className="adm-btn-primary" type="button" disabled={Boolean(busyId)} onClick={() => void runMutation()}>{busyId ? 'Đang xử lý…' : confirmCopy.button}</button>
    </>} />
  </main>;
}
