'use client';

// The three dialogs that write a learner profile (`students`): edit or create,
// archive, restore. Shared by /admin/students and the learner profile (mục
// 1093). They only draw a draft; the page owns the read, the write and the
// reload.
import type { FormEvent } from 'react';

import type { StudentDraft } from '@/app/(authed-admin)/(students)/admin/students/admin-student-types';
import { Dialog, Field } from '@/components/admin-directory-ui';

/** What the archive and restore dialogs show of the learner. */
export type DialogStudent = {
  id: string;
  full_name: string;
  user_id: string | null;
  archive_reason?: string | null;
};
type Archive<S> = { student: S; reason: string; deactivateAccount: boolean; error: string };
type Restore<S> = { student: S; reactivateAccount: boolean; error: string };

type DialogProps<D> = {
  /** null: closed. */
  draft: D | null;
  busy: boolean;
  onChange: (draft: D) => void;
  onClose: () => void;
  onSubmit: (event: FormEvent) => void;
};

function Actions({ form, busy, label, onClose }: { form: string; busy: boolean; label: string; onClose: () => void }) {
  return (
    <>
      <button className="adm-btn-secondary" type="button" onClick={onClose} disabled={busy}>Hủy</button>
      <button className="adm-btn-primary" type="submit" form={form} disabled={busy}>{label}</button>
    </>
  );
}

export function StudentEditDialog({ draft, busy, onChange, onClose, onSubmit }: DialogProps<StudentDraft>) {
  const set = (part: Partial<StudentDraft>) => { if (draft) onChange({ ...draft, ...part, error: '' }); };
  return (
    <Dialog
      open={Boolean(draft)}
      title={draft?.id ? 'Sửa hồ sơ học viên' : 'Thêm học viên'}
      description="Các trường tuỳ chọn để trống sẽ được xóa khỏi hồ sơ khi lưu."
      busy={busy}
      onClose={onClose}
      actions={<Actions form="asd-student-form" busy={busy} onClose={onClose} label={busy ? 'Đang lưu…' : draft?.id ? 'Lưu thay đổi' : 'Tạo học viên'} />}
    >
      <form id="asd-student-form" className="acd-form asd-form" onSubmit={onSubmit}>
        <Field label="Mã học viên"><input autoFocus required maxLength={64} value={draft?.studentCode || ''} onChange={(event) => set({ studentCode: event.target.value })} disabled={busy} /></Field>
        <Field label="Họ tên"><input required maxLength={255} value={draft?.fullName || ''} onChange={(event) => set({ fullName: event.target.value })} disabled={busy} /></Field>
        <div className="asd-form__row">
          <Field label="Band hiện tại"><input type="number" min="0" max="9" step="0.5" value={draft?.currentBand || ''} onChange={(event) => set({ currentBand: event.target.value })} disabled={busy} /></Field>
          <Field label="Band mục tiêu"><input type="number" min="0" max="9" step="0.5" value={draft?.targetBand || ''} onChange={(event) => set({ targetBand: event.target.value })} disabled={busy} /></Field>
        </div>
        <Field label="Ngày mục tiêu"><input type="date" value={draft?.targetDate || ''} onChange={(event) => set({ targetDate: event.target.value })} disabled={busy} /></Field>
        <Field label="Ghi chú học tập"><textarea rows={4} value={draft?.notes || ''} onChange={(event) => set({ notes: event.target.value })} disabled={busy} /></Field>
        {draft?.error && <div className="acd-inline-error" role="alert">{draft.error}</div>}
      </form>
    </Dialog>
  );
}

export function StudentArchiveDialog<S extends DialogStudent>({ draft, busy, onChange, onClose, onSubmit }: DialogProps<Archive<S>>) {
  return (
    <Dialog
      open={Boolean(draft)}
      title={`Lưu trữ ${draft?.student.full_name || 'học viên'}`}
      description="Bài làm, điểm và lịch sử được giữ nguyên. Học viên rời mọi lớp đang học, không vào được Writing/lớp và không kích hoạt lại được bằng mã mới. Có thể khôi phục sau."
      busy={busy}
      onClose={onClose}
      actions={<Actions form="asd-archive-form" busy={busy} onClose={onClose} label={busy ? 'Đang lưu trữ…' : 'Lưu trữ'} />}
    >
      <form id="asd-archive-form" className="acd-form asd-form" onSubmit={onSubmit}>
        <Field label={draft?.deactivateAccount ? 'Lý do (bắt buộc khi khoá tài khoản)' : 'Lý do (tuỳ chọn)'}>
          <textarea rows={3} maxLength={500} value={draft?.reason || ''} aria-required={draft?.deactivateAccount || undefined} onChange={(event) => draft && onChange({ ...draft, reason: event.target.value, error: '' })} disabled={busy} />
        </Field>
        {draft?.student.user_id
          ? <label className="asd-check-field"><input type="checkbox" checked={draft.deactivateAccount} onChange={(event) => onChange({ ...draft, deactivateAccount: event.target.checked, error: '' })} disabled={busy} /> Khoá luôn tài khoản đăng nhập (kể cả Speaking)</label>
          : <p className="asd-hint">Hồ sơ chưa liên kết tài khoản đăng nhập.</p>}
        {draft?.error && <div className="acd-inline-error" role="alert">{draft.error}</div>}
      </form>
    </Dialog>
  );
}

export function StudentRestoreDialog<S extends DialogStudent>({ draft, busy, onChange, onClose, onSubmit }: DialogProps<Restore<S>>) {
  return (
    <Dialog
      open={Boolean(draft)}
      title={`Khôi phục ${draft?.student.full_name || 'học viên'}`}
      description="Học viên trở lại danh sách và các lớp đã rời khi lưu trữ (lớp đã bị xóa sẽ bỏ qua). Bài làm vẫn nguyên."
      busy={busy}
      onClose={onClose}
      actions={<Actions form="asd-restore-form" busy={busy} onClose={onClose} label={busy ? 'Đang khôi phục…' : 'Khôi phục'} />}
    >
      <form id="asd-restore-form" className="acd-form asd-form" onSubmit={onSubmit}>
        {draft?.student.archive_reason ? <p className="asd-hint">Lý do lưu trữ: {draft.student.archive_reason}</p> : null}
        {draft?.student.user_id ? <label className="asd-check-field"><input type="checkbox" checked={draft.reactivateAccount} onChange={(event) => onChange({ ...draft, reactivateAccount: event.target.checked, error: '' })} disabled={busy} /> Mở lại tài khoản đăng nhập nếu đang bị khoá</label> : null}
        {draft?.error && <div className="acd-inline-error" role="alert">{draft.error}</div>}
      </form>
    </Dialog>
  );
}
