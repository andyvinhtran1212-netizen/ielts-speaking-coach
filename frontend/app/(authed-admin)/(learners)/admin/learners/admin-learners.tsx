'use client';

// Danh bạ học viên (ADMINIA-0074 FR-020, FR-021, FR-028, FR-034, FR-035;
// plan 5.4; G09-T10). One row per person from GET /admin/learners (G09-T03).
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Field,
  AdminV2Page,
  AdminV2StatusBanner,
  adminV2MessageOf,
  type AdminV2Banner,
} from '@/components/admin/v2';
import { LearnerSummary } from '@/components/admin/learner-summary';
import { cx } from '@/components/ui/cx';
import { getAdminCohorts } from '@/lib/admin-cohorts-api';
import {
  assignLearnersToCohortOutcome,
  createDirectoryLearner,
  getLearnerDirectory,
  getLearnerSummary,
  importDirectoryLearners,
  type LearnerDirectoryWire,
  type LearnerRowWire,
  type LearnerSummaryWire,
} from '@/lib/admin-learners-api';
import {
  ATTENTION_OPTIONS,
  BULK_ACTION_MAX,
  COURSES_PENDING_TEXT,
  CREDITS_OPTIONS,
  KIND_OPTIONS,
  NOTIFY_HANDOFF_KEY,
  PAGE_SIZE,
  ROLE_OPTIONS,
  STATUS_OPTIONS,
  assignableIds,
  attentionText,
  cohortsText,
  coursesText,
  creditsText,
  directoryApiQuery,
  directoryCsv,
  directoryQueryString,
  kindText,
  lastActiveText,
  notifyHandoff,
  notifyHref,
  parseDirectoryQuery,
  profileHref,
} from '@/lib/admin-learners-model.mjs';
import { normalizeCohortPicker, studentDraft, validateStudentDraft } from '@/lib/admin-students-model.mjs';
import { formatLateJoinerAssignBanner } from '@/lib/admin-class-detail-model.mjs';
import { assignmentHref } from '@/lib/admin-writing-assignments-model.mjs';

import styles from './admin-learners.module.css';

type State = ReturnType<typeof parseDirectoryQuery>;
type Banner = AdminV2Banner | null;
type Cohort = { id: string; name: string };
type Draft = ReturnType<typeof studentDraft> & { error?: string };
type Quick = { row: LearnerRowWire; summary: LearnerSummaryWire | null; failed: string[]; error: string | null };

function saveCsv(text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'danh-ba-hoc-vien.csv';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function AdminLearners() {
  const admin = useAdminProfile();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  // Keyed on the string: the params object is not stable across renders.
  const queryText = search?.toString() ?? '';
  const state = useMemo(() => parseDirectoryQuery(queryText), [queryText]);
  const [data, setData] = useState<LearnerDirectoryWire | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draftQ, setDraftQ] = useState(state.q);
  const [cohorts, setCohorts] = useState<Cohort[] | null>(null);
  const [selected, setSelected] = useState<Map<string, LearnerRowWire>>(new Map());
  const [bulkCohort, setBulkCohort] = useState('');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [csvErrors, setCsvErrors] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [quick, setQuick] = useState<Quick | null>(null);
  const sequence = useRef(0);
  const current = useRef(state);
  current.current = state;
  const csvInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async (s: State) => {
    const id = ++sequence.current;
    setLoading(true);
    setLoadError(null);
    try {
      const out = await getLearnerDirectory(directoryApiQuery(s));
      if (id !== sequence.current) return false;
      setData(out);
      if (out?.items?.length) {
        setSelected((prev) => {
          if (!prev.size) return prev;
          let changed = false;
          const next = new Map(prev);
          for (const row of out.items) {
            if (next.has(row.ref)) {
              next.set(row.ref, row);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      return true;
    } catch (caught) {
      if (id !== sequence.current) return false;
      console.warn('[admin-learners] directory load failed', caught);
      setLoadError(adminV2MessageOf(caught));
      return false;
    } finally {
      if (id === sequence.current) setLoading(false);
    }
  }, []);

  // Only the newest request fills the table (sequence guard in load); rows of
  // the previous query are cleared so they cannot be selected meanwhile.
  useEffect(() => { setDraftQ(state.q); setData(null); void load(state); }, [load, state]);
  // Preserve multi-page selection across page turns and reloads; reset only
  // when active filters or signed-in admin change.
  const filterKey = useMemo(
    () => `${directoryQueryString({ ...state, page: 1 })}|${admin.id ?? ''}`,
    [state, admin.id],
  );
  useEffect(() => { setSelected(new Map()); }, [filterKey]);
  useEffect(() => {
    getAdminCohorts({ isActive: true })
      .then((out) => setCohorts(normalizeCohortPicker(out) as Cohort[]))
      .catch((caught) => { console.warn('[admin-learners] cohorts failed', caught); setCohorts(null); });
  }, [admin.id]);

  // Search waits for a pause in typing, then lands in the URL like every filter.
  useEffect(() => {
    const next = draftQ.trim();
    if (next === state.q) return undefined;
    const timer = window.setTimeout(() => go({ q: next }), 350);
    return () => window.clearTimeout(timer);
  }, [draftQ]); // eslint-disable-line react-hooks/exhaustive-deps

  function go(next: Partial<State>) {
    router.push(`${pathname}${directoryQueryString({ ...state, page: 1, ...next })}`);
  }

  const reload = async (outcome: string | { kind: 'success' | 'warning'; text: string }) => {
    const bannerOutcome = typeof outcome === 'string' ? { kind: 'success' as const, text: outcome } : outcome;
    const fresh = await load(current.current);
    setBanner(fresh ? bannerOutcome
      : { kind: 'error', text: `${bannerOutcome.text} Chưa tải lại được danh bạ; bấm Tải lại.` });
  };

  const items = data?.items ?? [];
  const pages = data ? Math.max(1, Math.ceil(data.total / (data.page_size || PAGE_SIZE))) : 1;
  const chosen = [...selected.values()];
  const onPageSelectedCount = items.reduce((count, r) => count + (selected.has(r.ref) ? 1 : 0), 0);
  const offPageCount = chosen.length - onPageSelectedCount;
  const overBulkCap = chosen.length > BULK_ACTION_MAX;
  const allChecked = items.length > 0 && items.every((r) => selected.has(r.ref));
  const filtered = Boolean(state.q || state.cohort || state.status || state.attention || state.role !== 'user,student');

  const toggle = (row: LearnerRowWire) => setSelected((prev) => {
    const next = new Map(prev);
    if (next.has(row.ref)) next.delete(row.ref); else next.set(row.ref, row);
    return next;
  });
  const toggleAll = () => setSelected((prev) => {
    const next = new Map(prev);
    if (allChecked) items.forEach((r) => next.delete(r.ref)); else items.forEach((r) => next.set(r.ref, r));
    return next;
  });

  const assign = async () => {
    if (!bulkCohort || busy || overBulkCap) return;
    const { ids, skipped } = assignableIds(chosen);
    if (!ids.length) { setBanner({ kind: 'error', text: 'Không ai trong số đã chọn có hồ sơ học viên để thêm vào lớp.' }); return; }
    setBusy(true); setBanner(null);
    try {
      const out = await assignLearnersToCohortOutcome(bulkCohort, ids);
      setSelected(new Map()); setBulkCohort('');
      const skippedText = skipped.length ? ` Bỏ qua ${skipped.length} người chưa có hồ sơ học viên: ${skipped.join(', ')}.` : '';
      const bannerOutcome = formatLateJoinerAssignBanner(
        `Đã thêm ${out.assigned} học viên vào lớp; các lớp khác giữ nguyên.${skippedText}`,
        out,
      ) as { kind: 'success' | 'warning'; text: string };
      await reload(bannerOutcome);
    } catch (caught) {
      setBanner({ kind: 'error', text: adminV2MessageOf(caught) });
    } finally { setBusy(false); }
  };

  const notifyBulkHref = notifyHref(chosen);
  const quickNotifyHref = quick ? notifyHref([quick.row]) : null;
  const remind = () => {
    if (!notifyBulkHref || overBulkCap) return;
    try { window.sessionStorage.setItem(NOTIFY_HANDOFF_KEY, notifyHandoff(chosen)); } catch { /* names are a convenience */ }
    router.push(notifyBulkHref);
  };

  const importCsv = async (file: File | undefined) => {
    if (!file || busy) return;
    setBusy(true); setBanner(null); setCsvErrors([]);
    try {
      const out = await importDirectoryLearners(file);
      const errors = out.errors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e)));
      setCsvErrors(errors);
      await reload(`Đã import ${out.imported} học viên${errors.length ? `; ${errors.length} dòng cần kiểm tra.` : '.'}`);
    } catch (caught) { setBanner({ kind: 'error', text: adminV2MessageOf(caught) }); }
    finally { setBusy(false); if (csvInput.current) csvInput.current.value = ''; }
  };

  const submitDraft = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || busy) return;
    const check = validateStudentDraft(draft);
    if (!check.ok || !check.body) { setDraft({ ...draft, error: check.error || 'Dữ liệu không hợp lệ.' }); return; }
    setBusy(true); setBanner(null);
    try {
      await createDirectoryLearner(check.body);
      setDraft(null);
      await reload('Đã tạo học viên.');
    } catch (caught) { setDraft({ ...draft, error: adminV2MessageOf(caught) }); }
    finally { setBusy(false); }
  };

  const openQuick = async (row: LearnerRowWire) => {
    setQuick({ row, summary: null, failed: [], error: null });
    try {
      const out = await getLearnerSummary(row.ref);
      const { sources_failed: failed, ...summary } = out;
      setQuick((cur) => (cur?.row.ref === row.ref ? { ...cur, summary, failed: failed ?? [] } : cur));
    } catch (caught) {
      setQuick((cur) => (cur?.row.ref === row.ref ? { ...cur, error: adminV2MessageOf(caught) } : cur));
    }
  };

  return (
    <AdminV2Page className={cx('la-shell', styles.shell)}>
      <header className={cx('la-header', styles.header)}>
        <div className={styles.headerCopy}>
          <h1 className={styles.title}>Học viên</h1>
          <p className={cx('subtitle', styles.subtitle)}>Mỗi người một dòng, gồm tài khoản đăng nhập và hồ sơ học viên. Bấm tên để mở hồ sơ.</p>
        </div>
        <div className={cx('la-header__actions', styles.headerActions)}>
          <input ref={csvInput} className={cx('sr-only', styles.srOnly)} type="file" accept=".csv,text/csv" aria-label="Chọn tệp CSV học viên"
            onChange={(e) => void importCsv(e.target.files?.[0])} />
          <a className={cx('adm-btn-secondary', styles.btnSecondary)} href="/admin/users">Tài khoản và mã</a>
          <button className={cx('adm-btn-secondary', styles.btnSecondary)} type="button" disabled={busy} onClick={() => csvInput.current?.click()}>Nhập CSV</button>
          <button className={cx('adm-btn-primary', styles.btnPrimary)} type="button" disabled={busy} onClick={() => setDraft(studentDraft() as Draft)}>Thêm học viên</button>
        </div>
      </header>

      <form className={cx('la-filters', styles.filters)} role="search" aria-label="Lọc danh bạ" onSubmit={(e) => { e.preventDefault(); go({ q: draftQ.trim() }); }}>
        <AdminV2Field label="Tìm">
          <input type="search" value={draftQ} maxLength={128} placeholder="Tên, email, mã học viên, mã kích hoạt"
            onChange={(e) => setDraftQ(e.target.value)} />
        </AdminV2Field>
        <AdminV2Field label="Dạng học viên" hint={COURSES_PENDING_TEXT}>
          <select disabled value="">{KIND_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
        </AdminV2Field>
        <AdminV2Field label="Lớp">
          <select value={state.cohort} disabled={!cohorts} onChange={(e) => go({ cohort: e.target.value })}>
            <option value="">{cohorts ? 'Tất cả lớp' : 'Chưa tải được danh sách lớp'}</option>
            {(cohorts ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </AdminV2Field>
        <AdminV2Field label="Trạng thái">
          <select value={state.status} onChange={(e) => go({ status: e.target.value })}>
            {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value} disabled={Boolean(o.needsCourses)}>
              {o.label}{o.needsCourses ? ' (chưa có)' : ''}</option>)}
          </select>
        </AdminV2Field>
        <AdminV2Field label="Vai trò">
          <select value={state.role} onChange={(e) => go({ role: e.target.value })}>
            {ROLE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </AdminV2Field>
        <AdminV2Field label="Cần chú ý">
          <select value={state.attention} onChange={(e) => go({ attention: e.target.value })}>
            {ATTENTION_OPTIONS.map((o) => <option key={o.value} value={o.value} disabled={Boolean(o.needsCourses)}>
              {o.label}{o.needsCourses ? ' (chưa có)' : ''}</option>)}
          </select>
        </AdminV2Field>
        <AdminV2Field label="Lượt chấm còn" hint={COURSES_PENDING_TEXT}>
          <select disabled value="">{CREDITS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
        </AdminV2Field>
      </form>

      <AdminV2StatusBanner banner={banner} className={banner ? `is-${banner.kind}` : undefined} />
      {csvErrors.length ? (
        <details className={cx('la-import-errors', styles.importErrors)}><summary>{csvErrors.length} dòng CSV chưa nhập được</summary>
          <ol>{csvErrors.map((e, i) => <li key={`${i}-${e}`}>{e}</li>)}</ol></details>
      ) : null}
      {data?.sources_failed?.length ? (
        <p className={cx('la-warning', styles.warning)} role="status">
          Chưa đọc được: {data.sources_failed.join(', ')}. Ô liên quan ghi “chưa có” hoặc “không đọc được”, không phải trống.
        </p>
      ) : null}
      {data?.undecided?.length ? (
        <p className={cx('la-note', styles.note)} role="status">
          {data.undecided.length} người chưa xác định được có trễ hay không nên chưa có trong kết quả lọc này.
        </p>
      ) : null}

      {chosen.length ? (
        <div className={cx('la-bulk', styles.bulk)} role="toolbar" aria-label="Thao tác với người đã chọn">
          <strong>
            Đã chọn {chosen.length} người
            {offPageCount > 0 ? ` (${offPageCount} người ở trang khác)` : ''}
          </strong>
          <select aria-label="Lớp cần gán" value={bulkCohort} disabled={!cohorts || busy} onChange={(e) => setBulkCohort(e.target.value)}>
            <option value="">Gán vào lớp…</option>
            {(cohorts ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <button className={cx('adm-btn-primary adm-btn-sm', styles.btnPrimary)} type="button" disabled={!bulkCohort || busy || overBulkCap} onClick={() => void assign()}>Gán</button>
          {/* Hidden until /admin/notifications is live (GOI-11), so it never routes to a 404. */}
          {notifyBulkHref ? (
            <button className={cx('adm-btn-secondary adm-btn-sm', styles.btnSecondary)} type="button" disabled={busy || overBulkCap} onClick={remind}>Gửi nhắc đăng ký lại…</button>
          ) : null}
          <button className={cx('adm-btn-secondary adm-btn-sm', styles.btnSecondary)} type="button" disabled title={COURSES_PENDING_TEXT}>Gia hạn quyền luyện lại…</button>
          <button className={cx('adm-btn-secondary adm-btn-sm', styles.btnSecondary)} type="button" disabled={busy} onClick={() => saveCsv(directoryCsv(chosen))}>Xuất danh sách (CSV)</button>
          <button className={cx('adm-btn-secondary adm-btn-sm', styles.btnSecondary)} type="button" disabled={busy} onClick={() => setSelected(new Map())}>Bỏ chọn</button>
          {overBulkCap ? (
            <small role="status">Tối đa {BULK_ACTION_MAX} người mỗi lần</small>
          ) : null}
          <small>Thu hồi quyền, gỡ khỏi lớp, khoá tài khoản: làm trong Vùng nguy hiểm của từng hồ sơ.</small>
        </div>
      ) : null}

      <div className={cx('la-result', styles.result)}>
        <strong>{data ? `${data.total.toLocaleString('vi-VN')} người · sắp theo tên` : loading ? 'Đang tải…' : ''}</strong>
        {state.role === 'user,student' ? <span>Mặc định ẩn tài khoản giáo viên và quản trị; đổi ở bộ lọc Vai trò.</span> : null}
      </div>

      {loadError ? (
        <div className={cx('la-warning', styles.warning)} role="alert">
          Chưa tải được danh bạ: {loadError}{' '}
          <button className={cx('adm-btn-secondary adm-btn-sm', styles.btnSecondary)} type="button" onClick={() => void load(current.current)}>Tải lại</button>
        </div>
      ) : null}
      {!data && loading && !loadError ? <p className={cx('la-empty', styles.empty)} role="status">Đang tải danh bạ…</p> : null}
      {data && !items.length ? (
        filtered
          ? <p className={cx('la-empty', styles.empty)}>Không có ai khớp bộ lọc. Bộ lọc vẫn giữ nguyên ở trên để thấy vì sao.</p>
          : <p className={cx('la-empty', styles.empty)}>Danh bạ chưa có ai. <button className={cx('adm-btn-primary adm-btn-sm', styles.btnPrimary)} type="button" onClick={() => setDraft(studentDraft() as Draft)}>Tạo học viên đầu tiên</button></p>
      ) : null}

      {items.length ? (
        <div className={cx('la-table-scroll', styles.tableScroll)}>
          <table className={cx('la-table', styles.table)}>
            <thead>
              <tr>
                <th scope="col"><input type="checkbox" aria-label="Chọn tất cả trên trang" checked={allChecked} onChange={toggleAll} /></th>
                <th scope="col">Học viên ↑</th>
                <th scope="col">Dạng</th>
                <th scope="col">Khoá và hạn</th>
                <th scope="col">Lớp</th>
                <th scope="col">Lượt chấm còn</th>
                <th scope="col">Hoạt động gần nhất</th>
                <th scope="col">Cần chú ý</th>
                <th scope="col"><span className={cx('sr-only', styles.srOnly)}>Xem nhanh</span></th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.ref}>
                  <td data-label="Chọn"><input type="checkbox" aria-label={`Chọn ${row.name}`} checked={selected.has(row.ref)} onChange={() => toggle(row)} /></td>
                  <td data-label="Học viên">
                    <a className={cx('la-name', styles.name)} href={profileHref(row.ref)}>{row.name}</a>
                    <div className={cx('la-sub', styles.sub)}>{[row.email, row.student_code].filter(Boolean).join(' · ')}</div>
                    {row.account_state === 'locked' ? <span className={cx('la-chip', styles.chip)}>Đã khoá</span> : null}
                    {row.profile_state === 'archived' ? <span className={cx('la-chip', styles.chip)}>Lưu trữ</span> : null}
                  </td>
                  <td data-label="Dạng">{kindText(row)}</td>
                  <td data-label="Khoá và hạn">{coursesText(row)}</td>
                  <td data-label="Lớp">{cohortsText(row)}</td>
                  <td data-label="Lượt chấm còn">{creditsText(row)}</td>
                  <td data-label="Hoạt động gần nhất">{lastActiveText(row.last_active_at)}</td>
                  <td data-label="Cần chú ý" className={row.attention?.length ? 'is-attention' : undefined}>{attentionText(row)}</td>
                  <td>
                    <button className={cx('adm-btn-secondary adm-btn-sm', styles.btnSecondary)} type="button" aria-label={`Xem nhanh ${row.name}`}
                      onClick={() => void openQuick(row)}>Xem nhanh</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {data && pages > 1 ? (
        <nav className={cx('la-pager', styles.pager)} aria-label="Trang">
          <button className={cx('adm-btn-secondary adm-btn-sm', styles.btnSecondary)} type="button" disabled={state.page <= 1} onClick={() => go({ page: state.page - 1 })}>‹ Trước</button>
          <span>Trang {state.page} trên {pages}</span>
          <button className={cx('adm-btn-secondary adm-btn-sm', styles.btnSecondary)} type="button" disabled={state.page >= pages} onClick={() => go({ page: state.page + 1 })}>Sau ›</button>
        </nav>
      ) : null}

      <AdminV2Dialog
        open={Boolean(quick)}
        variant="drawer"
        title={quick ? `Xem nhanh · ${quick.row.name}` : 'Xem nhanh'}
        className={cx('la-drawer', styles.drawer)}
        onClose={() => setQuick(null)}
        actions={quick ? (
          <>
            <a className={cx('adm-btn-primary', styles.btnPrimary)} href={profileHref(quick.row.ref)}>Mở hồ sơ</a>
            {quickNotifyHref ? (
              <a className={cx('adm-btn-secondary', styles.btnSecondary)} href={quickNotifyHref}
                onClick={() => { try { window.sessionStorage.setItem(NOTIFY_HANDOFF_KEY, notifyHandoff([quick.row])); } catch { /* convenience */ } }}>Gửi nhắc</a>
            ) : null}
            {quick.row.student_id && quick.row.cohorts?.length ? (
              <a className={cx('adm-btn-secondary', styles.btnSecondary)} href={assignmentHref({}, { studentId: quick.row.student_id })}>Giao bài…</a>
            ) : null}
          </>
        ) : null}
      >
        {quick?.error ? <p className={cx('la-warning', styles.warning)} role="alert">Chưa tải được tóm tắt: {quick.error}</p> : null}
        {quick && !quick.summary && !quick.error ? <p className={cx('la-empty', styles.empty)} role="status">Đang tải…</p> : null}
        {quick?.summary ? <LearnerSummary summary={quick.summary} sourcesFailed={quick.failed} /> : null}
      </AdminV2Dialog>

      <AdminV2Dialog
        open={Boolean(draft)}
        size="md"
        title="Thêm học viên"
        busy={busy}
        onClose={() => setDraft(null)}
        actions={<>
          <button className={cx('adm-btn-secondary', styles.btnSecondary)} type="button" disabled={busy} onClick={() => setDraft(null)}>Huỷ</button>
          <button className={cx('adm-btn-primary', styles.btnPrimary)} type="submit" form="la-student-form" disabled={busy}>{busy ? 'Đang lưu…' : 'Tạo học viên'}</button>
        </>}
      >
        <p className={styles.note}>Các trường tuỳ chọn có thể để trống.</p>
        <form id="la-student-form" className={cx('acd-form', styles.form)} onSubmit={submitDraft}>
          <AdminV2Field label="Mã học viên"><input required maxLength={64} value={draft?.studentCode || ''}
            onChange={(e) => draft && setDraft({ ...draft, studentCode: e.target.value, error: '' })} /></AdminV2Field>
          <AdminV2Field label="Họ tên"><input required maxLength={255} value={draft?.fullName || ''}
            onChange={(e) => draft && setDraft({ ...draft, fullName: e.target.value, error: '' })} /></AdminV2Field>
          {draft?.error ? <div className={cx('acd-inline-error', styles.inlineError)} role="alert">{draft.error}</div> : null}
        </form>
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
