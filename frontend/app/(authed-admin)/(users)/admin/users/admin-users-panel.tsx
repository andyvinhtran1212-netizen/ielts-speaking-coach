'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getAdminAccessCodes, getAdminUsers } from '@/lib/admin-users-api';
import {
  clearPendingIssuance,
  isDefiniteClientError,
  issuanceFingerprint,
  newClientRequestId,
  readPendingIssuance,
  savePendingIssuance,
} from '@/lib/admin-code-replay';
import { formatLateJoinerAssignBanner } from '@/lib/admin-class-detail-model.mjs';
import { normalizeUsersPayload, selectUsers, validateCodeDraft, vnEndOfDayIso } from '@/lib/admin-users-model.mjs';
import { checkDueDateYear } from '@/lib/due-date-year';
import { patchBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';

import { AdminSecurityHistory } from './admin-security-history';
import {
  activeChangeBanner,
  canManageStaff,
  REASON_MAX,
  revokeRetryBanner,
  roleChangeBanner,
  validateReason,
} from './admin-staff-security-model.mjs';

import type { AdminCohort, AdminUser, Banner, SortState } from './admin-user-types';
import { CODE_TYPES, ROLES } from './admin-user-types';
import {
  codeTypeLabel,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  formatDate,
  LoadingState,
  messageOf,
  PermissionsPicker,
  SortButton,
  StatusBanner,
} from './admin-user-ui';

type GenerateAndAssignResponse = {
  code?: string;
  replayed?: boolean;
  cohort_joined?: boolean;
  cohort_join_reason?: 'no_student_profile' | 'student_archived' | 'cohort_archived' | 'left_cohort' | 'join_failed' | null;
  backfilled?: number;
  backfill_failed?: boolean;
  backfill_partial?: boolean;
};

function generateAssignBanner(
  response: GenerateAndAssignResponse | null | undefined,
  reloaded: boolean,
): Banner {
  const code = response?.code || '';
  const replayed = response?.replayed === true;
  const reloadSuffix = reloaded ? '' : ' (chưa tải lại được dữ liệu chuẩn.)';
  if (response?.cohort_joined === true) {
    const baseText = replayed
      ? `Mã ${code} đã được cấp từ lần gửi trước (không tạo thêm mã mới), đã ở trong lớp.`
      : `Đã tạo và gán mã ${code}, đã thêm vào lớp.`;
    const outcome = formatLateJoinerAssignBanner(
      baseText,
      response,
    ) as { kind: 'success' | 'warning'; text: string };
    // admin-user-ui StatusBanner supports 'success' | 'error' (role='alert' for non-success).
    return reloaded
      ? { kind: outcome.kind === 'success' ? 'success' : 'error', text: outcome.text }
      : { kind: 'error', text: `${outcome.text}${reloadSuffix}` };
  }
  if (response?.cohort_joined === false) {
    const prefix = replayed
      ? `Mã ${code} đã được cấp từ lần gửi trước (không tạo thêm mã mới)`
      : `Đã tạo và gán mã ${code}`;
    const reasonText = response.cohort_join_reason === 'no_student_profile'
      ? `${prefix}, nhưng chưa thêm vào lớp vì tài khoản này chưa có hồ sơ học viên. Hãy tạo hồ sơ rồi thêm vào lớp ở trang lớp.`
      : response.cohort_join_reason === 'student_archived'
        ? `${prefix}, nhưng chưa thêm vào lớp vì hồ sơ học viên đang lưu trữ.`
        : response.cohort_join_reason === 'cohort_archived'
          ? `${prefix}, nhưng chưa thêm vào lớp vì lớp đã lưu trữ.`
          : response.cohort_join_reason === 'left_cohort'
            ? `${prefix}; học viên đã rời lớp nên không tự thêm lại.`
            : `${prefix}, nhưng chưa thêm được vào lớp. Hãy thêm ở trang lớp.`;
    return {
      kind: 'error',
      text: `${reasonText}${reloadSuffix}`,
    };
  }
  if (replayed) {
    return reloaded
      ? { kind: 'success', text: `Mã ${code} đã được cấp từ lần gửi trước (không tạo thêm mã mới).` }
      : { kind: 'error', text: `Mã ${code} đã được cấp từ lần gửi trước nhưng chưa tải lại được dữ liệu chuẩn.` };
  }
  return reloaded
    ? { kind: 'success', text: `Đã tạo và gán mã ${code} cho người dùng.` }
    : { kind: 'error', text: `Đã tạo và gán mã ${code} nhưng chưa tải lại được dữ liệu chuẩn.` };
}

type ConfirmState = null | {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  run: () => Promise<void>;
};

// ADMINAAL2-0032 T011: suspend/reactivate needs a 3–500 char reason (FR-006).
type StaffActionDraft = { user: AdminUser; nextActive: boolean; reason: string; error: string };
// The outcome of a staff-security mutation, with the follow-up it still needs:
// `revoke` retries POST …/revoke-sessions (FR-008), `reactivate` repeats the
// PATCH after a failed unban.
type StaffOutcome = {
  kind: 'success' | 'warning' | 'error';
  text: string;
  retry: 'revoke' | 'reactivate' | null;
};
type StaffNotice = null | (StaffOutcome & { user: AdminUser; reason: string });

type ConvertDraft = { user: AdminUser; studentCode: string; fullName: string; error: string };
type GenerateDraft = {
  user: AdminUser;
  codeType: 'mass' | 'direct' | 'staff';
  cohortId: string;
  permissions: string[];
  sessionLimit: string;
  expiresAt: string;
  error: string;
};

export function AdminUsersPanel({ profileId, cohorts, cohortsError, initialUserId = '' }: {
  profileId: string;
  cohorts: AdminCohort[];
  cohortsError: string | null;
  initialUserId?: string;
}) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner>(null);
  const [role, setRole] = useState('');
  const [search, setSearch] = useState('');
  const [focusedUserId, setFocusedUserId] = useState(initialUserId.trim());
  const [sort, setSort] = useState<SortState>({ field: 'created_at', order: 'desc' });
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [convert, setConvert] = useState<ConvertDraft | null>(null);
  const [generate, setGenerate] = useState<GenerateDraft | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [staffAction, setStaffAction] = useState<StaffActionDraft | null>(null);
  const [staffNotice, setStaffNotice] = useState<StaffNotice>(null);
  const [staffPendingId, setStaffPendingId] = useState<string | null>(null);
  const [historyUser, setHistoryUser] = useState<AdminUser | null>(null);
  const expiresInputRef = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);

  const loadUsers = useCallback(async (silent = false) => {
    const requestId = ++sequence.current;
    if (!silent) setLoading(true);
    setLoadError(null);
    try {
      const payload = normalizeUsersPayload(await getAdminUsers()) as AdminUser[];
      if (requestId !== sequence.current) return false;
      setUsers(payload);
      return true;
    } catch (caught) {
      if (requestId !== sequence.current) return false;
      setLoadError(messageOf(caught));
      return false;
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setUsers([]);
    setBanner(null);
    setStaffNotice(null);
    setStaffAction(null);
    setHistoryUser(null);
    setRole('');
    setSearch('');
    setSort({ field: 'created_at', order: 'desc' });
    void loadUsers();
    return () => { sequence.current += 1; };
  }, [profileId, loadUsers]);

  useEffect(() => {
    setFocusedUserId(initialUserId.trim());
  }, [initialUserId]);

  const focusedUsers = useMemo(
    () => (focusedUserId ? users.filter((user) => user.id === focusedUserId) : users),
    [users, focusedUserId],
  );
  const rows = useMemo(
    () => selectUsers(focusedUsers, { role, search }, sort) as AdminUser[],
    [focusedUsers, role, search, sort],
  );
  const showNotFound = Boolean(!loading && !loadError && focusedUserId && focusedUsers.length === 0);
  const clearFocusedUser = () => {
    setFocusedUserId('');
    setRole('');
    setSearch('');
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('user')) {
        url.searchParams.delete('user');
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      }
    }
  };
  const stats = useMemo(() => ({
    total: users.length,
    active: users.filter((user) => user.is_active).length,
    staff: users.filter((user) => user.role !== 'student').length,
    coded: users.filter((user) => user.code_summary.has_active_code).length,
    codeLookupFailed: users.some((user) => user.code_summary.lookup_failed),
  }), [users]);

  const sortBy = (field: string) => setSort((current) => ({
    field,
    order: current.field === field && current.order === 'desc' ? 'asc' : 'desc',
  }));

  const mutate = async (action: () => Promise<unknown>, success: string) => {
    if (mutationBusy) return;
    setMutationBusy(true);
    setBanner(null);
    setStaffNotice(null);
    try {
      await action();
      const reloaded = await loadUsers(true);
      setBanner(reloaded
        ? { kind: 'success', text: success }
        : { kind: 'error', text: `${success} Tuy nhiên chưa tải lại được dữ liệu chuẩn; hãy bấm Tải lại.` });
    } catch (caught) {
      setBanner({ kind: 'error', text: messageOf(caught) });
    } finally {
      setMutationBusy(false);
    }
  };

  const askRoleChange = (user: AdminUser, nextRole: string) => {
    if (nextRole === user.role) return;
    setConfirm({
      title: 'Xác nhận đổi vai trò',
      body: user.id === profileId && nextRole !== 'admin'
        ? 'Bạn không thể tự hạ quyền admin của chính mình.'
        : `Đổi ${user.email || user.display_name || 'người dùng này'} từ ${user.role} sang ${nextRole}?`,
      confirmLabel: 'Đổi vai trò',
      danger: user.id === profileId && nextRole !== 'admin',
      run: user.id === profileId && nextRole !== 'admin'
        ? async () => { throw new Error('Không thể tự hạ quyền admin của chính mình.'); }
        : async () => changeRole(user, nextRole),
    });
  };

  // Every staff-security outcome is shown only after the canonical list reloads.
  const finishStaffChange = async (user: AdminUser, reason: string, outcome: StaffOutcome) => {
    const reloaded = await loadUsers(true);
    setStaffNotice(reloaded
      ? { ...outcome, user, reason }
      : {
        ...outcome,
        kind: outcome.kind === 'success' ? 'error' : outcome.kind,
        text: `${outcome.text} Tuy nhiên chưa tải lại được dữ liệu chuẩn; hãy bấm Tải lại.`,
        user,
        reason,
      });
  };

  // FR-007/FR-019: a refused change (409 last_admin, 409
  // account_suspended_role_change) shows the backend's message, and the list
  // is reloaded so the row shows the unchanged role.
  const changeRole = async (user: AdminUser, nextRole: string) => {
    if (mutationBusy) return;
    setMutationBusy(true);
    setBanner(null);
    setStaffNotice(null);
    try {
      const response = await patchBrowserJsonAt(
        '/admin/users/{user_id}/role',
        `/admin/users/${encodeURIComponent(user.id)}/role`,
        { role: nextRole },
      );
      await finishStaffChange(user, '', roleChangeBanner(nextRole, response));
    } catch (caught) {
      const reloaded = await loadUsers(true);
      setBanner({ kind: 'error', text: reloaded ? messageOf(caught) : `${messageOf(caught)} Chưa tải lại được dữ liệu chuẩn; hãy bấm Tải lại.` });
    } finally {
      setMutationBusy(false);
    }
  };

  const openStaffAction = (user: AdminUser) => {
    if (mutationBusy || !canManageStaff(user, profileId)) return;
    setStaffAction({ user, nextActive: !user.is_active, reason: '', error: '' });
  };

  const setStaffActive = (user: AdminUser, nextActive: boolean, reason: string) => patchBrowserJsonAt(
    '/admin/users/{user_id}/active',
    `/admin/users/${encodeURIComponent(user.id)}/active`,
    { is_active: nextActive, reason },
  );

  const submitStaffAction = async () => {
    if (!staffAction || mutationBusy) return;
    const invalid = validateReason(staffAction.reason);
    if (invalid) {
      setStaffAction({ ...staffAction, error: invalid });
      return;
    }
    const { user, nextActive } = staffAction;
    const reason = staffAction.reason.trim();
    setMutationBusy(true);
    setStaffPendingId(user.id);
    setBanner(null);
    setStaffNotice(null);
    try {
      const response = await setStaffActive(user, nextActive, reason);
      setStaffAction(null);
      await finishStaffChange(user, reason, activeChangeBanner(nextActive, response));
    } catch (caught) {
      // The dialog stays open with the typed reason; the list is reloaded in
      // case an unanswered request still committed.
      setStaffAction({ ...staffAction, error: messageOf(caught) });
      await loadUsers(true);
    } finally {
      setMutationBusy(false);
      setStaffPendingId(null);
    }
  };

  const runStaffRetry = async () => {
    if (!staffNotice?.retry || mutationBusy) return;
    const { retry, user, reason } = staffNotice;
    setMutationBusy(true);
    setStaffPendingId(user.id);
    try {
      if (retry === 'revoke') {
        const response = await postBrowserJsonAt(
          '/admin/users/{user_id}/revoke-sessions',
          `/admin/users/${encodeURIComponent(user.id)}/revoke-sessions`,
          reason ? { reason } : {},
        );
        await finishStaffChange(user, reason, revokeRetryBanner(response));
      } else {
        const response = await setStaffActive(user, true, reason);
        await finishStaffChange(user, reason, activeChangeBanner(true, response));
      }
    } catch (caught) {
      await loadUsers(true);
      setStaffNotice({ kind: 'error', text: messageOf(caught), retry, user, reason });
    } finally {
      setMutationBusy(false);
      setStaffPendingId(null);
    }
  };

  const submitConvert = async () => {
    if (!convert || mutationBusy) return;
    const studentCode = convert.studentCode.trim();
    const fullName = convert.fullName.trim();
    if (!studentCode || !fullName) {
      setConvert({ ...convert, error: 'Mã học viên và họ tên là bắt buộc.' });
      return;
    }
    setMutationBusy(true);
    try {
      await window.api.post('/admin/students', {
        user_id: convert.user.id,
        student_code: studentCode,
        full_name: fullName,
      });
      setConvert(null);
      setBanner({ kind: 'success', text: `Đã tạo hồ sơ học viên cho ${fullName}.` });
    } catch (caught) {
      const message = messageOf(caught);
      setConvert({ ...convert, error: /409|đã là học viên/i.test(message) ? 'Người dùng này đã là học viên.' : message });
    } finally {
      setMutationBusy(false);
    }
  };

  const submitGenerate = async () => {
    if (!generate || mutationBusy) return;
    const validation = validateCodeDraft({
      codeType: generate.codeType,
      cohortId: generate.cohortId || null,
      permissions: generate.permissions,
      sessionLimitRaw: generate.sessionLimit.trim(),
    });
    if (!validation.ok) {
      setGenerate({ ...generate, error: validation.error || 'Dữ liệu mã không hợp lệ.' });
      return;
    }
    let expiresAt: string | null = null;
    try {
      if (expiresInputRef.current?.validity?.badInput) {
        throw new RangeError('Ngày hết hạn không hợp lệ.');
      }
      const yearError = checkDueDateYear(generate.expiresAt, new Date(), 10);
      if (yearError) {
        setGenerate({ ...generate, error: yearError });
        return;
      }
      expiresAt = vnEndOfDayIso(generate.expiresAt);
    } catch (caught) {
      setGenerate({ ...generate, error: messageOf(caught) });
      return;
    }
    const fingerprint = issuanceFingerprint({
      targetUserId: generate.user.id,
      codeType: generate.codeType,
      cohortId: generate.cohortId || null,
      permissions: generate.permissions,
      sessionLimit: validation.sessionLimit,
      expiresAt,
    });
    const pending = readPendingIssuance(profileId, 'generate_and_assign', generate.user.id);
    if (pending?.uncertain && pending.fingerprint !== fingerprint) {
      setMutationBusy(true);
      try {
        const [codesRefreshed] = await Promise.all([
          getAdminAccessCodes().then(() => true).catch(() => false),
          loadUsers(true),
        ]);
        if (codesRefreshed) {
          clearPendingIssuance(profileId, 'generate_and_assign', generate.user.id);
          setGenerate({
            ...generate,
            error: 'Lần trước chưa rõ kết quả. Đã tải lại danh sách mã để bạn kiểm tra trước khi gửi nội dung mới.',
          });
        } else {
          setGenerate({
            ...generate,
            error: 'Lần trước chưa rõ kết quả và chưa tải lại được danh sách mã. Hãy tải lại trước khi đổi nội dung.',
          });
        }
      } finally {
        setMutationBusy(false);
      }
      return;
    }

    const clientRequestId = pending && pending.fingerprint === fingerprint
      ? pending.clientRequestId
      : newClientRequestId();
    savePendingIssuance(profileId, 'generate_and_assign', generate.user.id, {
      clientRequestId,
      fingerprint,
      uncertain: true,
    });

    setMutationBusy(true);
    try {
      const response = await window.api.post<GenerateAndAssignResponse>('/admin/access-codes/generate-and-assign', {
        user_id: generate.user.id,
        permissions: generate.permissions,
        code_type: generate.codeType,
        cohort_id: generate.cohortId || null,
        session_limit: validation.sessionLimit,
        expires_at: expiresAt,
        client_request_id: clientRequestId,
      });
      clearPendingIssuance(profileId, 'generate_and_assign', generate.user.id);
      const reloaded = await loadUsers(true);
      setGenerate(null);
      setBanner(generateAssignBanner(response, reloaded));
    } catch (caught) {
      if (isDefiniteClientError(caught)) {
        clearPendingIssuance(profileId, 'generate_and_assign', generate.user.id);
      }
      setGenerate({ ...generate, error: messageOf(caught) });
    } finally {
      setMutationBusy(false);
    }
  };

  const runConfirm = async () => {
    if (!confirm || mutationBusy) return;
    const current = confirm;
    setConfirm(null);
    try {
      await current.run();
    } catch (caught) {
      setBanner({ kind: 'error', text: messageOf(caught) });
    }
  };

  return (
    <section id="users-panel" className="au-pane" aria-label="Danh sách người dùng">
      <div className="au-stat-grid" aria-label="Tổng quan người dùng">
        <div className="au-stat"><span>Tổng tài khoản</span><strong>{stats.total.toLocaleString('vi-VN')}</strong></div>
        <div className="au-stat"><span>Đang hoạt động</span><strong>{stats.active.toLocaleString('vi-VN')}</strong></div>
        <div className="au-stat"><span>Quản trị & giảng viên</span><strong>{stats.staff.toLocaleString('vi-VN')}</strong></div>
        <div className="au-stat"><span>Có mã hiệu lực</span><strong>{stats.codeLookupFailed ? '—' : stats.coded.toLocaleString('vi-VN')}</strong></div>
      </div>

      <StatusBanner banner={banner} />
      {staffNotice && (
        <div
          className={staffNotice.kind === 'warning' ? 'au-inline-warning' : `au-banner is-${staffNotice.kind}`}
          role={staffNotice.kind === 'success' ? 'status' : 'alert'}
          data-testid="staff-security-notice"
        >
          <span>{staffNotice.text}</span>
          {staffNotice.retry && (
            <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void runStaffRetry()} disabled={mutationBusy}>
              {mutationBusy ? 'Đang xử lý…' : staffNotice.retry === 'revoke' ? 'Thu hồi phiên lại' : 'Thử lại'}
            </button>
          )}
        </div>
      )}
      {cohortsError && <div className="au-inline-warning" role="alert">Không tải được danh sách lớp: {cohortsError}. Chức năng tạo mã Trực tiếp tạm thời chưa dùng được.</div>}

      <div className="au-toolbar">
        <Field label="Vai trò">
          <select value={role} onChange={(event) => setRole(event.target.value)}>
            <option value="">Tất cả vai trò</option>
            {ROLES.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </Field>
        <Field label="Tìm tài khoản">
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tên hoặc email…" />
        </Field>
        <button className="adm-btn-secondary" type="button" onClick={() => { setRole(''); setSearch(''); }} disabled={!role && !search}>Xóa lọc</button>
        {focusedUserId && !showNotFound && (
          <button className="adm-btn-secondary" type="button" onClick={clearFocusedUser}>Xem tất cả</button>
        )}
        <button className="adm-btn-secondary" type="button" onClick={() => void loadUsers()} disabled={loading || mutationBusy}>{loading ? 'Đang tải…' : 'Tải lại'}</button>
      </div>

      {loadError && <div className="au-inline-error" role="alert">Không tải được người dùng: {loadError}</div>}
      {rows.some((u) => u.sessions_today_lookup_failed || u.sessions_today == null) && (
        <div className="au-inline-error" role="status">⚠ Chưa đọc được số phiên hôm nay. Tải lại trang để thử lại.</div>
      )}
      {loading && !users.length ? <LoadingState /> : loadError && !users.length ? null : showNotFound ? (
        <div className="au-empty" role="status">
          <strong>Không tìm thấy tài khoản này</strong>
          <span>Mã tài khoản trong đường dẫn không khớp tài khoản nào.</span>
          <button className="adm-btn-secondary" type="button" onClick={clearFocusedUser}>Xem tất cả</button>
        </div>
      ) : rows.length === 0 ? (
        <EmptyState title="Không có tài khoản phù hợp" detail="Thử xóa bộ lọc hoặc tìm bằng email khác." />
      ) : (
        <div className="au-table-scroll" data-testid="users-table-scroll">
          <table className="au-table au-users-table au-table--cards">
            <thead><tr>
              <th><SortButton field="display_name" sort={sort} onSort={sortBy}>Người dùng</SortButton></th>
              <th>Mã kích hoạt</th>
              <th><SortButton field="code_type" sort={sort} onSort={sortBy}>Loại</SortButton></th>
              <th>Quyền</th>
              <th><SortButton field="code_status" sort={sort} onSort={sortBy}>Trạng thái mã</SortButton></th>
              <th><SortButton field="cohort_name" sort={sort} onSort={sortBy}>Lớp</SortButton></th>
              <th><SortButton field="role" sort={sort} onSort={sortBy}>Vai trò</SortButton></th>
              <th>Phiên hôm nay</th>
              <th>Tài khoản</th>
              <th><SortButton field="created_at" sort={sort} onSort={sortBy}>Ngày tạo</SortButton></th>
              <th>Thao tác</th>
            </tr></thead>
            <tbody>{rows.map((user) => {
              const summary = user.code_summary;
              const primary = summary.codes[0];
              return <tr key={user.id}>
                <td data-label="Người dùng"><div className="au-user-cell"><strong>{user.display_name || 'Chưa có tên'}</strong><span>{user.email || 'Chưa có email'}</span></div></td>
                <td data-label="Mã kích hoạt">{summary.lookup_failed ? <span className="au-warning-text">⚠ Chưa đọc được mã</span> : primary ? <div className="au-code-cell"><code>{primary.code || '—'}</code>{summary.code_count > 1 && <span>+{summary.code_count - 1} mã</span>}</div> : <span className="au-muted">Chưa có mã</span>}</td>
                <td data-label="Loại">{summary.lookup_failed ? '—' : summary.code_type ? <span className="adm-chip">{codeTypeLabel(summary.code_type)}</span> : '—'}</td>
                <td data-label="Quyền"><span className="au-permission-summary">{summary.lookup_failed ? '—' : summary.permissions.length ? summary.permissions.join(', ') : '—'}</span></td>
                <td data-label="Trạng thái mã">{summary.lookup_failed ? <span className="au-warning-text">⚠ Chưa đọc được mã</span> : summary.has_active_code ? <span className="adm-status-pill is-active">Có mã hiệu lực</span> : <span className="adm-status-pill is-inactive">Không có mã active</span>}</td>
                <td data-label="Lớp">{user.cohort_names.length ? <div className="au-cohort-list">{user.cohort_names.map((name) => <span className="adm-chip" key={name}>{name}</span>)}{user.cohort_lookup_failed ? <span className="au-warning-text">⚠ lookup failed</span> : null}</div> : user.cohort_lookup_failed ? <span className="au-warning-text">⚠ Không đọc được lớp</span> : user.cohort_name || '—'}</td>
                <td data-label="Vai trò"><span className={`au-role is-${user.role}`}>{user.role}</span></td>
                <td data-label="Phiên hôm nay" className="au-number">{user.sessions_today == null || user.sessions_today_lookup_failed ? '—' : user.sessions_today.toLocaleString('vi-VN')}</td>
                <td data-label="Tài khoản">{user.is_active ? <span className="adm-status-pill is-active">Active</span> : <span className="adm-status-pill is-revoked">Inactive</span>}</td>
                <td data-label="Ngày tạo"><time dateTime={user.created_at || undefined}>{formatDate(user.created_at)}</time></td>
                <td data-label="Thao tác"><div className="au-row-actions">
                  <label className="sr-only" htmlFor={`role-${user.id}`}>Đổi vai trò của {user.email}</label>
                  <select id={`role-${user.id}`} value={user.role} onChange={(event) => askRoleChange(user, event.target.value)} disabled={mutationBusy}>
                    {ROLES.map((item) => <option key={item} value={item}>{item}</option>)}
                  </select>
                  {canManageStaff(user, profileId) && <button
                    className={user.is_active ? 'adm-btn-danger adm-btn-sm' : 'adm-btn-secondary adm-btn-sm'}
                    type="button"
                    onClick={() => openStaffAction(user)}
                    disabled={mutationBusy}
                  >{staffPendingId === user.id ? 'Đang xử lý…' : user.is_active ? 'Tạm khóa' : 'Mở khóa'}</button>}
                  <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => setHistoryUser(user)}>Lịch sử quyền</button>
                  <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => setConvert({ user, studentCode: user.email.split('@')[0] || '', fullName: user.display_name || user.email, error: '' })}>Tạo hồ sơ HV</button>
                  {!summary.lookup_failed && !summary.has_active_code && <button className="adm-btn-primary adm-btn-sm" type="button" onClick={() => setGenerate({ user, codeType: 'mass', cohortId: '', permissions: ['all'], sessionLimit: '', expiresAt: '', error: '' })}>Tạo + gán mã</button>}
                  {!summary.lookup_failed && summary.has_active_code && primary && <button className="adm-btn-danger adm-btn-sm" type="button" onClick={() => setConfirm({
                    title: 'Gỡ người dùng khỏi mã',
                    body: `Gỡ ${user.email || user.display_name} khỏi mã ${primary.code}? Tài khoản sẽ mất quyền từ mã này ngay, nhưng lịch sử kích hoạt được giữ nguyên.`,
                    confirmLabel: 'Gỡ khỏi mã',
                    danger: true,
                    run: async () => mutate(
                      () => window.api.delete(`/admin/access-codes/${encodeURIComponent(primary.id)}/users/${encodeURIComponent(user.id)}`),
                      'Đã gỡ người dùng khỏi mã.',
                    ),
                  })}>Gỡ khỏi mã</button>}
                </div></td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      )}

      <ConfirmDialog state={confirm} busy={mutationBusy} onClose={() => setConfirm(null)} onConfirm={() => void runConfirm()} />

      <Dialog
        open={Boolean(staffAction)}
        title={staffAction?.nextActive ? 'Mở khóa tài khoản' : 'Tạm khóa tài khoản'}
        description={staffAction ? (staffAction.nextActive
          ? `Mở khóa ${staffAction.user.email || staffAction.user.display_name || staffAction.user.id}? Tài khoản sẽ đăng nhập lại được với vai trò ${staffAction.user.role}.`
          : `Tạm khóa ${staffAction.user.email || staffAction.user.display_name || staffAction.user.id}? Mọi phiên đăng nhập sẽ bị thu hồi và tài khoản không đăng nhập lại được cho đến khi được mở khóa.`) : undefined}
        busy={mutationBusy}
        onClose={() => setStaffAction(null)}
        actions={<>
          <button className="adm-btn-secondary" type="button" onClick={() => setStaffAction(null)} disabled={mutationBusy}>Hủy</button>
          <button className={staffAction?.nextActive ? 'adm-btn-primary' : 'adm-btn-danger'} type="button" onClick={() => void submitStaffAction()} disabled={mutationBusy}>
            {mutationBusy ? 'Đang xử lý…' : staffAction?.nextActive ? 'Mở khóa' : 'Tạm khóa'}
          </button>
        </>}
      >
        {staffAction && <>
          <Field label="Lý do" hint={`${staffAction.reason.trim().length}/${REASON_MAX} ký tự (tối thiểu 3). Ctrl+Enter để xác nhận.`}>
            <textarea
              value={staffAction.reason}
              maxLength={REASON_MAX}
              rows={4}
              disabled={mutationBusy}
              onChange={(event) => setStaffAction({ ...staffAction, reason: event.target.value, error: '' })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void submitStaffAction();
                }
              }}
            />
          </Field>
          {staffAction.error && <div className="au-inline-error" role="alert">{staffAction.error}</div>}
        </>}
      </Dialog>

      <Dialog
        open={Boolean(historyUser)}
        title="Lịch sử quyền"
        description={historyUser ? historyUser.email || historyUser.display_name || historyUser.id : undefined}
        onClose={() => setHistoryUser(null)}
        wide
        actions={<button className="adm-btn-secondary" type="button" onClick={() => setHistoryUser(null)}>Đóng</button>}
      >
        {historyUser && <AdminSecurityHistory userId={historyUser.id} />}
      </Dialog>

      <Dialog
        open={Boolean(convert)}
        title="Tạo hồ sơ học viên"
        description={convert ? `Liên kết hồ sơ roster cho ${convert.user.email || convert.user.id}.` : undefined}
        busy={mutationBusy}
        onClose={() => setConvert(null)}
        actions={<>
          <button className="adm-btn-secondary" type="button" onClick={() => setConvert(null)} disabled={mutationBusy}>Hủy</button>
          <button className="adm-btn-primary" type="button" onClick={() => void submitConvert()} disabled={mutationBusy}>{mutationBusy ? 'Đang tạo…' : 'Tạo hồ sơ'}</button>
        </>}
      >
        {convert && <>
          <Field label="Mã học viên"><input value={convert.studentCode} maxLength={64} onChange={(event) => setConvert({ ...convert, studentCode: event.target.value, error: '' })} /></Field>
          <Field label="Họ và tên"><input value={convert.fullName} maxLength={255} onChange={(event) => setConvert({ ...convert, fullName: event.target.value, error: '' })} /></Field>
          {convert.error && <div className="au-inline-error" role="alert">{convert.error}</div>}
        </>}
      </Dialog>

      <Dialog
        open={Boolean(generate)}
        title="Tạo và gán mã"
        description={generate ? `Mã mới được kích hoạt trực tiếp cho ${generate.user.email || generate.user.id}.` : undefined}
        busy={mutationBusy}
        onClose={() => setGenerate(null)}
        actions={<>
          <button className="adm-btn-secondary" type="button" onClick={() => setGenerate(null)} disabled={mutationBusy}>Hủy</button>
          <button className="adm-btn-primary" type="button" onClick={() => void submitGenerate()} disabled={mutationBusy}>{mutationBusy ? 'Đang tạo…' : 'Tạo + gán mã'}</button>
        </>}
      >
        {generate && <>
          <Field label="Loại mã">
            <select value={generate.codeType} onChange={(event) => setGenerate({ ...generate, codeType: event.target.value as GenerateDraft['codeType'], cohortId: event.target.value === 'direct' ? generate.cohortId : '', error: '' })}>
              {CODE_TYPES.map((item) => <option key={item} value={item}>{codeTypeLabel(item)}</option>)}
            </select>
          </Field>
          {generate.codeType === 'direct' && <Field label="Lớp">
            <select value={generate.cohortId} onChange={(event) => setGenerate({ ...generate, cohortId: event.target.value, error: '' })} disabled={Boolean(cohortsError)}>
              <option value="">Chọn lớp…</option>
              {cohorts.map((cohort) => <option key={cohort.id} value={cohort.id}>{cohort.name}</option>)}
            </select>
          </Field>}
          <PermissionsPicker value={generate.permissions} onChange={(permissions) => setGenerate({ ...generate, permissions, error: '' })} />
          <div className="au-form-grid">
            <Field label="Giới hạn lượt" hint="Để trống nếu không giới hạn."><input type="number" min="1" value={generate.sessionLimit} onChange={(event) => setGenerate({ ...generate, sessionLimit: event.target.value, error: '' })} /></Field>
            <Field label="Ngày hết hạn" hint="Để trống nếu không hết hạn; hết hạn cuối ngày (giờ VN).">
              <input
                ref={expiresInputRef}
                type="date"
                value={generate.expiresAt}
                onChange={(event) => setGenerate((current) => (
                  current ? { ...current, expiresAt: event.target.value, error: '' } : current
                ))}
                onInput={() => setGenerate((current) => (
                  current && current.error ? { ...current, error: '' } : current
                ))}
              />
            </Field>
          </div>
          {generate.error && <div className="au-inline-error" role="alert">{generate.error}</div>}
        </>}
      </Dialog>
    </section>
  );
}
