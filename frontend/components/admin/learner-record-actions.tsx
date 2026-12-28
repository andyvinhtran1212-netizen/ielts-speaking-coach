'use client';

// Edit, archive and restore a learner profile from /admin/learners/[ref] (mục
// 1093): the block and the danger-zone row of the Khoá và quyền tab, and the
// strip an archived profile shows on every tab. The page passes `ctx` (admin,
// ref, account, profile id) as the key too, so a dialog or a pending read never
// outlives the profile it was opened on, and hands every result to
// `onDone`, which drops it when the page is on another profile by then.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';

import type { ArchiveDraft, RestoreDraft, Student, StudentDraft } from '@/app/(authed-admin)/(students)/admin/students/admin-student-types';
import { messageOf } from '@/components/admin-directory-ui';
import { StudentArchiveDialog, StudentEditDialog, StudentRestoreDialog, type DialogStudent } from '@/components/admin/student-record-dialogs';
import type { LearnerDetailWire } from '@/lib/admin-learners-api';
import { formatDay } from '@/lib/admin-learners-model.mjs';
import { formatLateJoinerAssignBanner } from '@/lib/admin-class-detail-model.mjs';
import { archiveStudentRecord, patchStudentRecord, readStudentRecord, restoreStudentRecord } from '@/lib/admin-student-record-api';
import { archiveDraftError, changedStudentBody, isArchivedStudent, restoredCohortCount, studentDraft } from '@/lib/admin-students-model.mjs';

export type RecordBanner = { kind: 'success' | 'warning' | 'error'; text: string };
/**
 * Reloads the profile, then shows the result. `result` gets the profile read
 * back, or null when that read failed (the write itself still stands).
 */
export type RecordDone = (ctx: string, result: (fresh: LearnerDetailWire | null) => RecordBanner) => void;

const NOT_REREAD = 'Chưa đọc lại được hồ sơ; tải lại trang để xem bản mới.';
const plain = (banner: RecordBanner) => (fresh: LearnerDetailWire | null): RecordBanner => (
  fresh ? banner : { kind: banner.kind === 'success' ? 'warning' : banner.kind, text: `${banner.text} ${NOT_REREAD}` });

function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

/** "Hồ sơ học viên" in the Khoá và quyền tab. */
export function LearnerRecordBlock({ ctx, studentId, archived, onDone }: {
  ctx: string; studentId: string | null; archived: boolean; onDone: RecordDone;
}) {
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState('');
  // `student` is the record the form was filled from: the edit is compared with it.
  const [editing, setEditing] = useState<{ student: Student; draft: StudentDraft } | null>(null);

  const open = async () => {
    if (!studentId || busy) return;
    setBusy(true);
    setReadError('');
    try {
      const student = await readStudentRecord(studentId);
      if (!mounted.current) return;
      if (isArchivedStudent(student)) {
        onDone(ctx, plain({ kind: 'error', text: 'Hồ sơ này vừa được lưu trữ, nên chưa sửa được. Khôi phục trước khi sửa.' }));
        return;
      }
      setEditing({ student, draft: studentDraft(student) as StudentDraft });
    } catch (caught) {
      if (mounted.current) setReadError(messageOf(caught));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!studentId || !editing || busy) return;
    const fail = (error: string) => setEditing({ ...editing, draft: { ...editing.draft, error } });
    const change = changedStudentBody(editing.student, editing.draft);
    if (!change.ok) { fail(change.error); return; }
    if (!Object.keys(change.body).length) { fail('Chưa đổi trường nào nên không có gì để lưu.'); return; }
    setBusy(true);
    try {
      await patchStudentRecord(studentId, change.body);
      setEditing(null);
      onDone(ctx, plain({ kind: 'success', text: 'Đã cập nhật hồ sơ học viên.' }));
    } catch (caught) {
      // The server gives a taken code no message of its own.
      const error = `Chưa lưu được: ${messageOf(caught)}${'student_code' in change.body ? ' Có thể mã này đã có người dùng.' : ''}`;
      // The tab was left (browser Back) while saving: say it on the page instead.
      if (mounted.current) fail(error); else onDone(ctx, plain({ kind: 'error', text: error }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="lp-block" aria-labelledby="lp-record">
        <h2 id="lp-record">Hồ sơ học viên</h2>
        {!studentId ? <p className="la-note">Chưa có hồ sơ học viên</p>
          : archived ? <p className="la-note">Hồ sơ đã lưu trữ. Khôi phục trước khi sửa.</p> : (
            <>
              <p>Mã học viên, họ tên, band hiện tại, mục tiêu và ghi chú học tập.</p>
              <button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => void open()}>
                {busy && !editing ? 'Đang đọc hồ sơ…' : 'Sửa hồ sơ'}
              </button>
              {readError ? <p className="la-warning" role="alert">Chưa đọc được hồ sơ nên chưa mở phần sửa: {readError}</p> : null}
            </>
          )}
      </section>
      <StudentEditDialog
        draft={editing?.draft ?? null}
        busy={busy}
        onChange={(draft) => setEditing((now) => (now ? { ...now, draft } : now))}
        onClose={() => setEditing(null)}
        onSubmit={(event) => void submit(event)}
      />
    </>
  );
}

/** "Lưu trữ học viên" in the danger zone; the page leaves it out for an archived profile. */
export function LearnerArchiveRow({ ctx, studentId, userId, name, onDone }: {
  ctx: string; studentId: string; userId: string | null; name: string; onDone: RecordDone;
}) {
  const mounted = useMounted();
  // The danger zone colours every heading and paragraph in it, so the dialog
  // is drawn beside it, still inside the page's own styles.
  const row = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<(Omit<ArchiveDraft, 'student'> & { student: DialogStudent }) | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || busy) return;
    const invalid = archiveDraftError(draft);
    if (invalid) { setDraft({ ...draft, error: invalid }); return; }
    const { reason, deactivateAccount } = draft;
    setBusy(true);
    try {
      await archiveStudentRecord(studentId, { reason, deactivateAccount });
      setDraft(null);
      onDone(ctx, (fresh) => {
        const kept = 'Bài làm và điểm được giữ nguyên.';
        if (!fresh) return { kind: 'warning', text: `Đã lưu trữ ${name}. ${kept} ${NOT_REREAD}` };
        // A repeated archive (the first answer was lost) changes nothing more,
        // so the lock is reported from the account read back, not assumed.
        if (deactivateAccount && fresh.account?.is_active) {
          return { kind: 'warning', text: `Đã lưu trữ ${name}, nhưng tài khoản đăng nhập vẫn chưa bị khoá. ${kept}` };
        }
        return { kind: 'success', text: `Đã lưu trữ ${name}${deactivateAccount ? ' và khoá tài khoản đăng nhập' : ''}. ${kept}` };
      });
    } catch (caught) {
      // The dialog keeps the reason; sending again repeats the same archive.
      const error = `Chưa lưu trữ được: ${messageOf(caught)}`;
      if (mounted.current) setDraft({ ...draft, error }); else onDone(ctx, plain({ kind: 'error', text: error }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lp-danger__row" ref={row}>
      <div>
        <strong>Lưu trữ học viên</strong>
        <p>Học viên rời mọi lớp đang học và không còn trong danh sách đang học. Bài làm, điểm và lịch sử giữ nguyên; khôi phục lại được.</p>
      </div>
      <button type="button" className="adm-btn-secondary" disabled={busy}
        onClick={() => setDraft({ student: { id: studentId, full_name: name, user_id: userId }, reason: '', deactivateAccount: false, error: '' })}>Lưu trữ học viên</button>
      {draft ? createPortal(
        <StudentArchiveDialog draft={draft} busy={busy} onChange={setDraft} onClose={() => setDraft(null)} onSubmit={(event) => void submit(event)} />,
        row.current?.closest('main') ?? document.body,
      ) : null}
    </div>
  );
}

/** The strip under the page actions, on every tab, while the profile is archived. */
export function LearnerArchivedStrip({ ctx, studentId, archivedAt, onDone }: {
  ctx: string; studentId: string; archivedAt: string; onDone: RecordDone;
}) {
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState('');
  const [draft, setDraft] = useState<RestoreDraft | null>(null);

  const moved = (name: string) => onDone(ctx, plain({ kind: 'error', text: `${name} không còn ở trạng thái lưu trữ.` }));

  const open = async () => {
    if (busy) return;
    setBusy(true);
    setReadError('');
    try {
      const student = await readStudentRecord(studentId);
      if (!mounted.current) return;
      if (!isArchivedStudent(student)) { moved(student.full_name); return; }
      setDraft({ student, reactivateAccount: false, error: '' });
    } catch (caught) {
      if (mounted.current) setReadError(messageOf(caught));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || busy) return;
    const { student, reactivateAccount } = draft;
    setBusy(true);
    try {
      const receipt = await restoreStudentRecord(studentId, reactivateAccount);
      setDraft(null);
      const count = restoredCohortCount(receipt);
      onDone(ctx, plain(formatLateJoinerAssignBanner(
        `Đã khôi phục ${student.full_name}; ${count ? `${count} lớp cũ được trả lại` : 'không có lớp cũ nào còn để trả lại'}.`, receipt)));
    } catch (caught) {
      if ((caught as { status?: number } | null)?.status === 409) {
        setDraft(null);
        moved(student.full_name);
      } else {
        setDraft({ ...draft, error: `Chưa khôi phục được: ${messageOf(caught)}` });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="acd-warning" role="group" aria-label="Hồ sơ đã lưu trữ">
        Đã lưu trữ ngày {formatDay(archivedAt)}.{' '}
        <button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => void open()}>
          {busy && !draft ? 'Đang đọc hồ sơ…' : 'Khôi phục'}
        </button>
        {readError ? <p role="alert">Chưa đọc được hồ sơ nên chưa mở phần khôi phục: {readError}</p> : null}
      </div>
      <StudentRestoreDialog draft={draft} busy={busy} onChange={setDraft} onClose={() => setDraft(null)} onSubmit={(event) => void submit(event)} />
    </>
  );
}
