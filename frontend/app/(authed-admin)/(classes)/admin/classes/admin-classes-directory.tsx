'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { getAdminCohorts, getCohortArchivePreview, getPendingLegacyClassConversions } from '@/lib/admin-cohorts-api';
import { getAdminCourses } from '@/lib/admin-courses-api';
import { Dialog, Field, messageOf, StatusBanner } from '@/components/admin-directory-ui';
import {
  changedCohortBody,
  cohortDraft,
  cohortSummary,
  courseOptionLabel,
  normalizeCohortsPayload,
  normalizeCoursesPayload,
  normalizePendingLegacyPayload,
  parseClassesMeteringFilter,
  selectCohorts,
  validateCohortDraft,
} from '@/lib/admin-classes-model.mjs';

import type { Banner, Cohort, CohortDraft, CohortPayload, Course } from './admin-class-types';

type ArchiveCounts = {
  active_members: number;
  open_writing_gives: number;
  open_class_items: number;
  unused_class_codes: number;
};
type ArchivePreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; counts: ArchiveCounts }
  | { status: 'unavailable'; message: string }
  | { status: 'not_found' }
  | { status: 'auth_error'; message: string }
  | { status: 'blocked'; message: string };
type ConfirmState = null | { cohort: Cohort; nextActive: boolean };
const MAX_ARCHIVE_REASON = 500;

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function normalizeArchiveCounts(payload: unknown): ArchiveCounts | null {
  if (!payload || typeof payload !== 'object') return null;
  const counts = (payload as { counts?: unknown }).counts;
  if (!counts || typeof counts !== 'object') return null;
  const record = counts as Record<string, unknown>;
  if (
    !isNonNegativeInt(record.active_members)
    || !isNonNegativeInt(record.open_writing_gives)
    || !isNonNegativeInt(record.open_class_items)
    || !isNonNegativeInt(record.unused_class_codes)
  ) {
    return null;
  }
  return {
    active_members: record.active_members,
    open_writing_gives: record.open_writing_gives,
    open_class_items: record.open_class_items,
    unused_class_codes: record.unused_class_codes,
  };
}

function errorStatus(caught: unknown): number | null {
  const status = (caught as { status?: unknown } | null)?.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

function isAbortError(caught: unknown): boolean {
  return (caught as { name?: unknown } | null)?.name === 'AbortError';
}
type MeteringFilter = 'all' | 'legacy';
type LegacyState = {
  status: 'idle' | 'loading' | 'ready' | 'error';
  ids: Set<string> | null;
  pendingByCohortId: Record<string, number>;
  error: string | null;
};

function Count({ value }: { value: number | null }) {
  return value == null ? <span className="acd-unknown">Chưa đọc được</span> : <>{value.toLocaleString('vi-VN')}</>;
}

function CourseCell({ cohort, lookupFailed }: { cohort: Cohort; lookupFailed: boolean }) {
  if (cohort.course) return (
    <div className="acd-course-cell">
      {cohort.course.code && <span className="adm-chip">{cohort.course.code}</span>}
      <span>{cohort.course.name}</span>
      {!cohort.course.is_active && <small>Đã lưu trữ</small>}
    </div>
  );
  if (cohort.course_id) return <span className="acd-unknown">{lookupFailed ? 'Không đọc được khoá' : 'Khoá không còn trong danh mục'}</span>;
  return <span className="acd-muted">Chưa gán khoá</span>;
}

function RosterCell({ cohort }: { cohort: Cohort }) {
  if (cohort.member_count == null) return <span className="acd-unknown">Không đọc được sĩ số</span>;
  return (
    <div className="acd-roster-cell">
      <strong>{cohort.member_count.toLocaleString('vi-VN')} học viên</strong>
      {cohort.unactivated_count == null
        ? <span className="acd-unknown">Chưa đọc được số chưa kích hoạt</span>
        : cohort.unactivated_count > 0 && <span>{cohort.unactivated_count.toLocaleString('vi-VN')} chưa kích hoạt</span>}
    </div>
  );
}

export function AdminClassesDirectory() {
  const profile = useAdminProfile();
  const [payload, setPayload] = useState<CohortPayload>({ cohorts: [], rollup_failed: false, course_lookup_failed: false });
  const [courses, setCourses] = useState<Course[]>([]);
  const [hasCohortSnapshot, setHasCohortSnapshot] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [coursesError, setCoursesError] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner>(null);
  const [status, setStatus] = useState('active');
  const [courseId, setCourseId] = useState('');
  const [search, setSearch] = useState('');
  const [metering, setMetering] = useState<MeteringFilter>('all');
  const [legacyState, setLegacyState] = useState<LegacyState>({
    status: 'idle', ids: null, pendingByCohortId: {}, error: null,
  });
  const [draft, setDraft] = useState<CohortDraft | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [archivePreview, setArchivePreview] = useState<ArchivePreviewState>({ status: 'idle' });
  const [reasonDraft, setReasonDraft] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const sequence = useRef(0);
  const legacySequence = useRef(0);
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const meteringRef = useRef<MeteringFilter>('all');
  const searchParams = useSearchParams();
  const hasRouterSearch = searchParams !== null;
  const searchQuery = searchParams?.toString() ?? '';
  const searchQueryRef = useRef<string | null>(hasRouterSearch ? searchQuery : null);
  searchQueryRef.current = hasRouterSearch ? searchQuery : null;

  const loadLegacyPending = useCallback(async () => {
    const requestId = ++legacySequence.current;
    setLegacyState((prev) => ({
      ...prev,
      status: 'loading',
      error: null,
    }));
    try {
      const normalized = normalizePendingLegacyPayload(await getPendingLegacyClassConversions());
      if (requestId !== legacySequence.current) return false;
      if (!normalized) {
        setLegacyState({
          status: 'error',
          ids: null,
          pendingByCohortId: {},
          error: 'Dữ liệu danh sách lớp chưa chuyển đo lượt không hợp lệ.',
        });
        return false;
      }
      setLegacyState({
        status: 'ready',
        ids: normalized.ids,
        pendingByCohortId: normalized.pendingByCohortId,
        error: null,
      });
      return true;
    } catch (caught) {
      if (requestId !== legacySequence.current) return false;
      setLegacyState({
        status: 'error',
        ids: null,
        pendingByCohortId: {},
        error: messageOf(caught),
      });
      return false;
    }
  }, []);

  const loadDirectory = useCallback(async (silent = false) => {
    const requestId = ++sequence.current;
    if (!silent) setLoading(true);
    setLoadError(null);
    setCoursesError(null);
    const shouldLoadLegacy = meteringRef.current === 'legacy';
    const [cohortResult, courseResult] = await Promise.allSettled([
      getAdminCohorts({ withRollup: true }),
      getAdminCourses(),
    ]);
    if (requestId !== sequence.current) return false;
    let canonical = true;
    if (cohortResult.status === 'fulfilled') {
      setPayload(normalizeCohortsPayload(cohortResult.value) as CohortPayload);
      setHasCohortSnapshot(true);
    } else {
      canonical = false;
      setLoadError(messageOf(cohortResult.reason));
    }
    if (courseResult.status === 'fulfilled') {
      setCourses(normalizeCoursesPayload(courseResult.value) as Course[]);
    } else {
      canonical = false;
      setCoursesError(messageOf(courseResult.reason));
    }
    setLoading(false);
    if (shouldLoadLegacy && meteringRef.current === 'legacy') {
      const legacyOk = await loadLegacyPending();
      if (!legacyOk) canonical = false;
    }
    return canonical;
  }, [loadLegacyPending]);

  const applyMetering = useCallback((next: MeteringFilter) => {
    meteringRef.current = next;
    setMetering(next);
    if (next === 'legacy') {
      void loadLegacyPending();
    } else {
      legacySequence.current += 1;
      setLegacyState({ status: 'idle', ids: null, pendingByCohortId: {}, error: null });
    }
  }, [loadLegacyPending]);

  useEffect(() => {
    setPayload({ cohorts: [], rollup_failed: false, course_lookup_failed: false });
    setCourses([]);
    setHasCohortSnapshot(false);
    setBanner(null);
    setStatus('active');
    setCourseId('');
    setSearch('');
    const initialMetering = parseClassesMeteringFilter(
      searchQueryRef.current ?? window.location.search,
    ) as MeteringFilter;
    meteringRef.current = initialMetering;
    setMetering(initialMetering);
    legacySequence.current += 1;
    setLegacyState({ status: 'idle', ids: null, pendingByCohortId: {}, error: null });
    void loadDirectory();
    return () => {
      sequence.current += 1;
      legacySequence.current += 1;
    };
  }, [profile.id, loadDirectory]);

  useEffect(() => {
    if (!hasRouterSearch) return;
    const next = parseClassesMeteringFilter(searchQuery) as MeteringFilter;
    if (next === meteringRef.current) return;
    applyMetering(next);
  }, [hasRouterSearch, searchQuery, applyMetering]);

  const rows = useMemo(
    () => selectCohorts(payload.cohorts, {
      status,
      courseId,
      search,
      metering,
      legacyCohortIds: legacyState.ids,
    }) as Cohort[],
    [payload.cohorts, status, courseId, search, metering, legacyState.ids],
  );
  const summary = useMemo(
    () => cohortSummary(payload.cohorts, payload.rollup_failed),
    [payload.cohorts, payload.rollup_failed],
  );
  const selectedCourseKnown = !draft?.courseId || courses.some((course) => course.id === draft.courseId);
  const showingStaleCohorts = Boolean(loadError && hasCohortSnapshot);

  const mutate = async (action: () => Promise<unknown>, success: string) => {
    if (mutationBusy) return;
    setMutationBusy(true);
    setBanner(null);
    try {
      await action();
      const reloaded = await loadDirectory(true);
      setBanner(reloaded
        ? { kind: 'success', text: success }
        : { kind: 'error', text: `${success} Tuy nhiên chưa tải lại được toàn bộ dữ liệu chuẩn; hãy bấm Tải lại.` });
    } catch (caught) {
      setBanner({ kind: 'error', text: messageOf(caught) });
    } finally {
      setMutationBusy(false);
    }
  };

  const submitDraft = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || mutationBusy) return;
    const validation = (draft.id ? changedCohortBody(draft) : validateCohortDraft(draft)) as { ok: boolean; error?: string; body?: Record<string, unknown>; changed?: boolean };
    if (!validation.ok || !validation.body) {
      setDraft({ ...draft, error: validation.error || 'Dữ liệu lớp không hợp lệ.' });
      return;
    }
    if (draft.id && validation.changed === false) {
      setDraft(null);
      return;
    }
    setMutationBusy(true);
    try {
      if (draft.id) await window.api.patch(`/admin/cohorts/${encodeURIComponent(draft.id)}`, validation.body);
      else await window.api.post('/admin/cohorts', validation.body);
      const wasEdit = Boolean(draft.id);
      const reloaded = await loadDirectory(true);
      setDraft(null);
      setBanner(reloaded
        ? { kind: 'success', text: wasEdit ? 'Đã lưu thông tin lớp.' : 'Đã tạo lớp.' }
        : { kind: 'error', text: 'Đã lưu lớp nhưng chưa tải lại được toàn bộ dữ liệu chuẩn.' });
    } catch (caught) {
      setDraft({ ...draft, error: messageOf(caught) });
    } finally {
      setMutationBusy(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
    };
  }, []);

  const cancelArchivePreview = useCallback(() => {
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
  }, []);

  const loadArchivePreview = useCallback(async (cohortId: string) => {
    cancelArchivePreview();
    const requestId = previewSeqRef.current;
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setArchivePreview({ status: 'loading' });
    try {
      const response = await getCohortArchivePreview(cohortId, controller.signal);
      if (!mountedRef.current || requestId !== previewSeqRef.current || controller.signal.aborted) return;
      const counts = normalizeArchiveCounts(response);
      if (!counts) {
        setArchivePreview({ status: 'unavailable', message: 'Dữ liệu số đếm chưa đầy đủ.' });
        return;
      }
      setArchivePreview({ status: 'ready', counts });
    } catch (caught) {
      if (!mountedRef.current || requestId !== previewSeqRef.current || controller.signal.aborted || isAbortError(caught)) return;
      const httpStatus = errorStatus(caught);
      if (httpStatus === 404) {
        setArchivePreview({ status: 'not_found' });
      } else if (httpStatus === 401 || httpStatus === 403) {
        setArchivePreview({ status: 'auth_error', message: messageOf(caught) });
      } else if (httpStatus == null || httpStatus >= 500) {
        setArchivePreview({ status: 'unavailable', message: messageOf(caught) });
      } else {
        setArchivePreview({ status: 'blocked', message: messageOf(caught) });
      }
    } finally {
      if (previewAbortRef.current === controller) previewAbortRef.current = null;
    }
  }, [cancelArchivePreview]);

  const openConfirm = (cohort: Cohort, nextActive: boolean) => {
    setConfirmError(null);
    setReasonDraft('');
    setConfirm({ cohort, nextActive });
    if (nextActive) {
      cancelArchivePreview();
      setArchivePreview({ status: 'idle' });
    } else {
      void loadArchivePreview(cohort.id);
    }
  };

  const closeConfirm = () => {
    cancelArchivePreview();
    setConfirm(null);
    setConfirmError(null);
    setReasonDraft('');
    setArchivePreview({ status: 'idle' });
  };

  const trimmedReason = reasonDraft.trim();
  const reasonLength = trimmedReason.length;
  const reasonTooLong = reasonLength > MAX_ARCHIVE_REASON;

  const runConfirm = async () => {
    if (!confirm || mutationBusy) return;
    const isArchiving = !confirm.nextActive;
    if (isArchiving && archivePreview.status !== 'ready' && archivePreview.status !== 'unavailable') return;
    if (reasonTooLong) {
      setConfirmError('Lý do lưu trữ tối đa 500 ký tự.');
      return;
    }
    const current = confirm;
    const reason = trimmedReason ? trimmedReason : null;
    const success = current.nextActive ? 'Đã khôi phục lớp.' : 'Đã lưu trữ lớp.';
    setMutationBusy(true);
    setBanner(null);
    setConfirmError(null);
    try {
      await window.api.patch(`/admin/cohorts/${encodeURIComponent(current.cohort.id)}`, {
        is_active: current.nextActive,
        archive_reason: reason,
      });
      const reloaded = await loadDirectory(true);
      closeConfirm();
      setBanner(reloaded
        ? { kind: 'success', text: success }
        : { kind: 'error', text: `${success} Tuy nhiên chưa tải lại được toàn bộ dữ liệu chuẩn; hãy bấm Tải lại.` });
    } catch (caught) {
      if (!mountedRef.current) return;
      setConfirmError(messageOf(caught));
    } finally {
      if (mountedRef.current) setMutationBusy(false);
    }
  };

  const changeMetering = (next: MeteringFilter) => {
    const url = new URL(window.location.href);
    if (next === 'legacy') url.searchParams.set('metering', 'legacy');
    else url.searchParams.delete('metering');
    const nextHref = `${url.pathname}${url.search}${url.hash}`;
    const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextHref !== currentHref) window.history.replaceState(null, '', nextHref);
    applyMetering(next);
  };

  const clearFilters = () => {
    setStatus('active');
    setCourseId('');
    setSearch('');
    if (metering !== 'all') changeMetering('all');
  };

  return (
    <main className="acd-shell">
      <header className="acd-header">
        <div>
          <p className="acd-eyebrow">Vận hành lớp học</p>
          <h1>Lớp <span>& Học viên</span></h1>
          <p>Theo dõi đúng sĩ số, trạng thái kích hoạt và khóa học trước khi mở workspace của từng lớp.</p>
        </div>
        <button className="adm-btn-primary" type="button" onClick={() => setDraft(cohortDraft() as CohortDraft)} disabled={mutationBusy}>Tạo lớp</button>
      </header>

      <nav className="acd-tabs" aria-label="Lớp và học viên">
        <Link className="is-active" href="/admin/classes" aria-current="page"><span>Lớp</span><small>Danh mục · sĩ số · trạng thái</small></Link>
        <Link href="/admin/students"><span>Học viên</span><small>Hồ sơ · xếp lớp · nhập CSV</small></Link>
      </nav>

      <section className="acd-kpis" aria-label="Tổng quan lớp học">
        <div className="acd-kpi"><span>Lớp đang hoạt động</span><strong>{hasCohortSnapshot ? `${summary.active.toLocaleString('vi-VN')} / ${summary.total.toLocaleString('vi-VN')}` : <span className="acd-unknown">Chưa đọc được</span>}</strong></div>
        <div className="acd-kpi"><span>Học viên trong lớp đang hoạt động</span><strong><Count value={hasCohortSnapshot ? summary.students : null} /></strong></div>
        <div className="acd-kpi"><span>Chưa kích hoạt</span><strong><Count value={hasCohortSnapshot ? summary.unactivated : null} /></strong></div>
      </section>

      <StatusBanner banner={banner} />
      {payload.rollup_failed && !loadError && <div className="acd-warning" role="alert">Không đọc được sĩ số các lớp. Các ô sĩ số được giữ ở trạng thái “không đọc được”, không thay bằng 0.</div>}
      {payload.course_lookup_failed && !loadError && <div className="acd-warning" role="alert">Máy chủ không đối chiếu được khóa học của lớp. Các liên kết khóa hiện tại được giữ nguyên.</div>}
      {coursesError && <div className="acd-warning" role="alert">Không tải được danh mục khóa học: {coursesError}. Bộ lọc khóa và lựa chọn khóa trong form tạm khóa.</div>}

      <section className="acd-workspace" aria-label="Danh sách lớp">
        <div className="acd-toolbar">
          <Field label="Trạng thái">
            <select value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="active">Đang hoạt động</option>
              <option value="archived">Đã lưu trữ</option>
              <option value="all">Tất cả</option>
            </select>
          </Field>
          <Field label="Khóa học">
            <select value={courseId} onChange={(event) => setCourseId(event.target.value)} disabled={Boolean(coursesError)}>
              <option value="">Tất cả khóa</option>
              {courses.map((course) => <option key={course.id} value={course.id}>{courseOptionLabel(course)}</option>)}
            </select>
          </Field>
          <Field label="Đo lượt">
            <select value={metering} onChange={(event) => changeMetering(event.target.value as MeteringFilter)}>
              <option value="all">Tất cả</option>
              <option value="legacy">Chưa chuyển đo lượt</option>
            </select>
          </Field>
          <Field label="Tìm lớp">
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tên lớp hoặc tiền tố mã…" />
          </Field>
          <button className="adm-btn-secondary" type="button" onClick={clearFilters} disabled={status === 'active' && !courseId && !search && metering === 'all'}>Xóa lọc</button>
          <button className="adm-btn-secondary" type="button" onClick={() => void loadDirectory()} disabled={loading || mutationBusy}>{loading ? 'Đang tải…' : 'Tải lại'}</button>
        </div>

        {metering === 'legacy' && (
          <div className="acd-filter-chips" role="region" aria-label="Bộ lọc đang áp dụng">
            <span className="acd-filter-chip">
              <span>Đang lọc: Lớp chưa chuyển sang đo lượt</span>
              <button type="button" onClick={() => changeMetering('all')}>Bỏ lọc đo lượt</button>
            </span>
          </div>
        )}

        <div className="acd-result-bar"><strong>{loadError ? (showingStaleCohorts ? `${rows.length.toLocaleString('vi-VN')} lớp · dữ liệu lần tải trước` : 'Chưa đọc được danh sách') : (metering === 'legacy' && (legacyState.status === 'idle' || legacyState.status === 'loading')) ? 'Đang tải số lớp chưa chuyển đo lượt…' : (metering === 'legacy' && legacyState.status !== 'ready') ? 'Chưa đọc được số lớp chưa chuyển đo lượt' : `${rows.length.toLocaleString('vi-VN')} lớp`}</strong><span>Số liệu tổng quan chỉ tính lớp đang hoạt động.</span></div>
        {loadError && <div className={showingStaleCohorts ? 'acd-warning' : 'acd-state is-error'} role="alert"><strong>Không tải được danh sách lớp mới nhất</strong><span>{loadError}{showingStaleCohorts ? ' Dữ liệu bên dưới có thể đã cũ.' : ''}</span><button className="adm-btn-secondary" type="button" onClick={() => void loadDirectory()}>Thử lại</button></div>}
        {metering === 'legacy' && legacyState.status === 'error' && <div className="acd-state is-error" role="alert"><strong>Không tải được danh sách lớp chưa chuyển sang đo lượt</strong><span>{legacyState.error}</span><button className="adm-btn-secondary" type="button" onClick={() => void loadLegacyPending()}>Thử lại</button></div>}
        {!loadError && (loading || (metering === 'legacy' && legacyState.status === 'loading')) && rows.length === 0 ? <div className="acd-state" role="status"><span className="acd-spinner" aria-hidden="true" />Đang tải dữ liệu lớp…</div> : null}
        {!loadError && !loading && !(metering === 'legacy' && legacyState.status !== 'ready') && rows.length === 0 ? <div className="acd-state"><strong>{metering === 'legacy' ? 'Không có lớp nào chưa chuyển sang đo lượt' : payload.cohorts.length ? 'Không có lớp khớp bộ lọc' : 'Chưa có lớp nào'}</strong><span>{metering === 'legacy' ? 'Thử bỏ lọc đo lượt hoặc điều chỉnh trạng thái, khóa học, từ khóa.' : payload.cohorts.length ? 'Thử đổi từ khóa, khóa học hoặc trạng thái.' : 'Tạo lớp đầu tiên để bắt đầu.'}</span></div> : null}
        {(!loadError || payload.cohorts.length > 0) && !(metering === 'legacy' && legacyState.status === 'error') && rows.length > 0 ? (
          <div className="acd-table-scroll" data-testid="classes-table-scroll">
            <table className="acd-table">
              <thead><tr><th>Lớp học</th><th>Khóa học</th><th>Sĩ số</th><th>Tiền tố mã</th><th>Trạng thái</th><th><span className="sr-only">Thao tác</span></th></tr></thead>
              <tbody>{rows.map((cohort) => {
                const pendingLegacyCount = metering === 'legacy' ? legacyState.pendingByCohortId[cohort.id] : undefined;
                return <tr key={cohort.id}>
                <td><div className="acd-class-cell"><Link href={`/admin/classes/${encodeURIComponent(cohort.id)}`}>{cohort.name}</Link>{cohort.description && <span>{cohort.description}</span>}</div></td>
                <td><CourseCell cohort={cohort} lookupFailed={payload.course_lookup_failed} /></td>
                <td><RosterCell cohort={cohort} /></td>
                <td><code>{cohort.code_prefix || '—'}</code></td>
                <td><div className="acd-status-cell"><span className={`adm-status-pill ${cohort.is_active ? 'is-active' : 'is-archived'}`}>{cohort.is_active ? 'Đang hoạt động' : 'Đã lưu trữ'}</span>{pendingLegacyCount != null && <span className="adm-chip">{pendingLegacyCount.toLocaleString('vi-VN')} chưa chuyển đo lượt</span>}</div></td>
                <td><div className="acd-actions">
                  <Link className="adm-btn-secondary adm-btn-sm" href={`/admin/classes/${encodeURIComponent(cohort.id)}`}>Mở lớp</Link>
                  <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => setDraft(cohortDraft(cohort) as CohortDraft)} disabled={mutationBusy}>Sửa</button>
                  <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => openConfirm(cohort, !cohort.is_active)} disabled={mutationBusy}>{cohort.is_active ? 'Lưu trữ' : 'Khôi phục'}</button>
                </div></td>
              </tr>;
              })}</tbody>
            </table>
          </div>
        ) : null}
      </section>

      <Dialog
        open={Boolean(draft)}
        title={draft?.id ? 'Sửa thông tin lớp' : 'Tạo lớp'}
        description={draft?.id ? 'Các trường để trống sẽ được xóa khỏi bản ghi khi lưu.' : 'Tạo một đợt học mới và có thể gắn với khóa học hiện có.'}
        busy={mutationBusy}
        onClose={() => setDraft(null)}
        actions={<>
          <button className="adm-btn-secondary" type="button" onClick={() => setDraft(null)} disabled={mutationBusy}>Hủy</button>
          <button className="adm-btn-primary" type="submit" form="acd-cohort-form" disabled={mutationBusy}>{mutationBusy ? 'Đang lưu…' : draft?.id ? 'Lưu thay đổi' : 'Tạo lớp'}</button>
        </>}
      >
        <form id="acd-cohort-form" className="acd-form" onSubmit={submitDraft}>
          <Field label="Tên lớp"><input autoFocus required maxLength={200} value={draft?.name || ''} onChange={(event) => draft && setDraft({ ...draft, name: event.target.value, error: '' })} /></Field>
          <Field label="Khóa học" hint={coursesError ? 'Không đọc được danh mục; giá trị hiện tại được giữ nguyên khi lưu.' : 'Bao gồm cả khóa đã lưu trữ để không làm mất liên kết lịch sử.'}>
            <select value={draft?.courseId || ''} onChange={(event) => draft && setDraft({ ...draft, courseId: event.target.value, error: '' })} disabled={Boolean(coursesError)}>
              <option value="">Chưa gán khóa</option>
              {draft?.courseId && !selectedCourseKnown && <option value={draft.courseId}>Khóa hiện tại (không đọc được tên)</option>}
              {courses.map((course) => <option key={course.id} value={course.id}>{courseOptionLabel(course)}</option>)}
            </select>
          </Field>
          <Field label="Tiền tố mã" hint="Tối đa 20 ký tự."><input maxLength={20} value={draft?.codePrefix || ''} onChange={(event) => draft && setDraft({ ...draft, codePrefix: event.target.value, error: '' })} placeholder="Ví dụ: AUG4" /></Field>
          <Field label="Mô tả"><textarea rows={4} value={draft?.description || ''} onChange={(event) => draft && setDraft({ ...draft, description: event.target.value, error: '' })} placeholder="Lịch học hoặc ghi chú vận hành…" /></Field>
          {draft?.error && <div className="acd-inline-error" role="alert">{draft.error}</div>}
        </form>
      </Dialog>

      <Dialog
        open={Boolean(confirm)}
        title={confirm?.nextActive ? 'Khôi phục lớp?' : 'Lưu trữ lớp?'}
        description={confirm?.nextActive
          ? <>Lớp <strong>{confirm.cohort.name}</strong> sẽ hiển thị lại với học viên và các bài đang mở sẽ mở lại theo hạn cũ.</>
          : <>Lớp <strong>{confirm?.cohort.name}</strong> sẽ bị ẩn khỏi học viên, không thể tham gia thêm, và các bài đang mở sẽ ngừng nhận bài nộp (bài viết tính giờ đang làm dở vẫn nộp được). Sĩ số và lịch sử không bị xóa.</>}
        busy={mutationBusy}
        onClose={closeConfirm}
        actions={confirm?.nextActive ? <>
          <button className="adm-btn-secondary" type="button" onClick={closeConfirm} disabled={mutationBusy}>Hủy</button>
          <button className="adm-btn-primary" type="button" onClick={() => void runConfirm()} disabled={mutationBusy || reasonTooLong}>{mutationBusy ? 'Đang lưu…' : 'Khôi phục'}</button>
        </> : archivePreview.status === 'not_found' || archivePreview.status === 'auth_error' ? (
          <button className="adm-btn-secondary" type="button" onClick={closeConfirm} disabled={mutationBusy}>Đóng</button>
        ) : archivePreview.status === 'blocked' ? <>
          <button className="adm-btn-secondary" type="button" onClick={closeConfirm} disabled={mutationBusy}>Hủy</button>
          <button className="adm-btn-secondary" type="button" onClick={() => confirm && void loadArchivePreview(confirm.cohort.id)} disabled={mutationBusy}>Thử lại</button>
        </> : <>
          <button className="adm-btn-secondary" type="button" onClick={closeConfirm} disabled={mutationBusy}>Hủy</button>
          {archivePreview.status === 'unavailable' && (
            <button className="adm-btn-secondary" type="button" onClick={() => confirm && void loadArchivePreview(confirm.cohort.id)} disabled={mutationBusy}>Thử lại</button>
          )}
          <button
            className="adm-btn-primary"
            type="button"
            onClick={() => void runConfirm()}
            disabled={mutationBusy || reasonTooLong || archivePreview.status === 'loading' || archivePreview.status === 'idle'}
          >
            {mutationBusy ? 'Đang lưu…' : archivePreview.status === 'unavailable' ? 'Vẫn lưu trữ' : 'Lưu trữ'}
          </button>
        </>}
      >
        {confirm && !confirm.nextActive && archivePreview.status === 'loading' && (
          <div className="acd-state" role="status"><span className="acd-spinner" aria-hidden="true" />Đang đếm…</div>
        )}
        {confirm && !confirm.nextActive && archivePreview.status === 'ready' && (() => {
          const { active_members, open_writing_gives, open_class_items, unused_class_codes } = archivePreview.counts;
          const items: string[] = [];
          if (active_members > 0) items.push(`${active_members.toLocaleString('vi-VN')} học viên đang học sẽ không thấy lớp.`);
          if (open_writing_gives > 0) items.push(`${open_writing_gives.toLocaleString('vi-VN')} bài Writing đang mở sẽ ngừng nhận bài (bài viết tính giờ đang làm dở vẫn nộp được).`);
          if (open_class_items > 0) items.push(`${open_class_items.toLocaleString('vi-VN')} bài lớp đang mở sẽ ngừng nhận bài.`);
          if (unused_class_codes > 0) items.push(`${unused_class_codes.toLocaleString('vi-VN')} mã lớp chưa dùng sẽ tạm không kích hoạt được (người nhập chỉ thấy báo mã không hợp lệ); khôi phục lớp thì dùng lại được.`);
          return items.length > 0
            ? <ul className="acd-archive-impact">{items.map((line) => <li key={line}>{line}</li>)}</ul>
            : <p className="acd-muted">Lớp không còn học viên hay bài đang mở.</p>;
        })()}
        {confirm && !confirm.nextActive && archivePreview.status === 'not_found' && (
          <div className="acd-inline-error" role="alert">Không tìm thấy lớp.</div>
        )}
        {confirm && !confirm.nextActive && archivePreview.status === 'auth_error' && (
          <div className="acd-inline-error" role="alert">{archivePreview.message}</div>
        )}
        {confirm && !confirm.nextActive && archivePreview.status === 'blocked' && (
          <div className="acd-inline-error" role="alert">{archivePreview.message}</div>
        )}
        {confirm && (confirm.nextActive || archivePreview.status === 'ready' || archivePreview.status === 'unavailable' || archivePreview.status === 'loading') && (
          <div className="acd-form">
            <Field label="Lý do (tùy chọn)" hint={`${reasonLength}/${MAX_ARCHIVE_REASON} ký tự (tính sau khi bỏ khoảng trắng đầu/cuối).`}>
              <textarea
                rows={3}
                value={reasonDraft}
                disabled={mutationBusy}
                onChange={(event) => {
                  setReasonDraft(event.target.value);
                  if (confirmError) setConfirmError(null);
                }}
                placeholder={confirm.nextActive ? 'Ghi chú lý do khôi phục…' : 'Ví dụ: Kết thúc khóa học…'}
              />
            </Field>
            {reasonTooLong && <div className="acd-inline-error" role="alert">Lý do lưu trữ tối đa 500 ký tự.</div>}
            {confirmError && <div className="acd-inline-error" role="alert">{confirmError}</div>}
          </div>
        )}
        {confirm && !confirm.nextActive && archivePreview.status === 'unavailable' && (
          <div className="acd-warning" role="alert">Chưa đếm được số học viên và bài đang mở. Bạn có thể thử lại hoặc vẫn lưu trữ — hệ thống sẽ tự đếm lại khi lưu.</div>
        )}
      </Dialog>
    </main>
  );
}
