'use client';

// MOCK-EXAM-DUPLICATE-1 (item 376, D-404): "Nhân bản kỳ thi". Creates a new
// draft through POST /admin/mock-exams with the source's settings only (see
// lib/mock-exam-duplicate-model.mjs); the list reads the API again afterwards.

import { useEffect, useState } from 'react';

import { Button, Dialog, Notice, TextField } from '@/components/ui';
import { messageOf } from '@/components/admin-directory-ui';
import { checkDueDateYear } from '@/lib/due-date-year';
import { getBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import {
  buildDuplicateBody,
  duplicateDateFields,
  duplicateTitle,
  missingSettings,
  settingLabel,
} from '@/lib/mock-exam-duplicate-model.mjs';
import { newExamCode } from '@/lib/mock-exam-org-model.mjs';

import styles from './mock-exam-org.module.css';

type ApiError = Error & { status?: number; code?: string | null };
type Flag = 'loading' | 'on' | 'off' | { error: string };
type Row = Record<string, unknown>;
type Body = Record<string, unknown> & { code: string };
// After a create whose outcome the server did not confirm: a new exam showed
// up under the issued code (maybe ours, maybe a concurrent create that won the
// code), or the list could not be read back yet. Either way the dialog makes
// no further write; the admin checks the exam on its own page.
type Pending =
  | { kind: 'appeared'; id: string; body: Body; missing: string[]; failure: string }
  | { kind: 'unknown'; body: Body; before: Set<string>; failure: string };

// Failures the server returns before it writes anything. Anything else (5xx,
// a lost response, a 400 from the follow-up write) may come after the draft
// was committed.
function definitelyNotCreated(failure: unknown): boolean {
  const status = (failure as ApiError).status;
  return status === 401 || status === 403 || status === 409 || status === 422;
}

async function readExams(): Promise<Row[]> {
  const response = await getBrowserJsonAt(EXAMS_PATH, EXAMS_PATH) as unknown;
  const exams = (response as { exams?: unknown })?.exams;
  if (!Array.isArray(exams)) throw new Error('Danh sách kỳ thi sai định dạng.');
  return exams.filter((e): e is Row => Boolean(e) && typeof e === 'object' && typeof (e as Row).id === 'string');
}

const EXAMS_PATH = '/admin/mock-exams';
const AUDIENCE_PATH = '/admin/mock-exams/{exam_id}/audience';

export function DuplicateExamDialog({ source, onClose, onCreated }: {
  source: Record<string, unknown> | null;
  onClose: () => void;
  onCreated: (id: string) => Promise<void>;
}) {
  const [flag, setFlag] = useState<Flag>('loading');
  const [code, setCode] = useState('');
  const [title, setTitle] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [openFrom, setOpenFrom] = useState('');
  const [openUntil, setOpenUntil] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const sourceId = typeof source?.id === 'string' ? source.id : null;

  useEffect(() => {
    if (!source || !sourceId) return;
    let dead = false;
    setCode(newExamCode());
    setTitle(duplicateTitle(source));
    setStartsAt(''); setOpenFrom(''); setOpenUntil('');
    setError(null);
    setPending(null);
    setFlag('loading');
    // Whether the mock_exam_audiences fields may be sent: the audience read
    // answers audiences_disabled while the flag is off.
    void (async () => {
      try {
        await getBrowserJsonAt(AUDIENCE_PATH, `/admin/mock-exams/${encodeURIComponent(sourceId)}/audience`);
        if (!dead) setFlag('on');
      } catch (caught) {
        if (dead) return;
        setFlag((caught as ApiError).code === 'audiences_disabled' ? 'off' : { error: messageOf(caught) });
      }
    })();
    return () => { dead = true; };
  }, [source, sourceId]);

  if (!source) return null;
  const ready = flag === 'on' || flag === 'off';
  // After an unconfirmed create the fields stay as sent: no new code, no second create.
  const locked = pending ? 'Giữ nguyên như lúc gửi để đối chiếu.' : undefined;
  const fields = ready ? duplicateDateFields(source, flag === 'on') : null;

  // Read the list again after an unconfirmed create. Nothing here writes: a
  // new exam under the code is only reported, never claimed as ours or
  // patched, because nothing the server returned ties it to this request.
  const readBack = async (body: Body, before: Set<string>, failure: string) => {
    let exams: Row[];
    try {
      exams = await readExams();
    } catch (caught) {
      setPending({ kind: 'unknown', body, before, failure });
      setError(`Không đọc lại được danh sách để biết đã có kỳ thi mã "${body.code}" chưa. (${messageOf(caught)})`);
      return;
    }
    const appeared = exams.find((row) => row.code === body.code && !before.has(row.id as string));
    if (!appeared) {
      // Not seen yet is not "not created": the server may still be writing
      // after the response was lost. Stay unconfirmed, keep the issued code.
      setPending({ kind: 'unknown', body, before, failure });
      setError(`Chưa thấy kỳ thi mã "${body.code}" trong danh sách. Máy chủ có thể vẫn đang ghi: chờ vài giây rồi bấm "Kiểm tra lại".`);
      return;
    }
    setPending({ kind: 'appeared', id: appeared.id as string, body, missing: missingSettings(body, appeared), failure });
    setError(null);
  };

  const submit = async () => {
    if (!ready || busy || pending) return;
    const yearError = checkDueDateYear(startsAt) || checkDueDateYear(openFrom) || checkDueDateYear(openUntil);
    if (yearError) { setError(yearError); return; }
    const built = buildDuplicateBody(source, { code, title, startsAt, openFrom, openUntil }, flag === 'on');
    if (!built.ok) { setError(built.error); return; }
    const body = built.value as Body;
    setBusy(true);
    setError(null);
    try {
      let before: Set<string>;
      try {
        const exams = await readExams();
        if (exams.some((row) => row.code === body.code)) {
          setError(`Mã "${body.code}" đã có kỳ thi khác dùng. Nhập mã khác.`);
          return;
        }
        before = new Set(exams.map((row) => row.id as string));
      } catch (caught) {
        setError(`Chưa đọc được danh sách kỳ thi, chưa tạo gì. Thử lại sau. (${messageOf(caught)})`);
        return;
      }
      let created: { id?: string } | null = null;
      try {
        created = await postBrowserJsonAt(EXAMS_PATH, EXAMS_PATH, body) as { id?: string } | null;
      } catch (caught) {
        const failure = caught as ApiError;
        if (definitelyNotCreated(caught)) {
          // A 409 is this request losing the code: never recover onto that exam.
          setError(failure.status === 409 && failure.code !== 'audiences_disabled'
            ? `Mã "${body.code}" đã có kỳ thi khác dùng. Nhập mã khác. (${messageOf(caught)})`
            : messageOf(caught));
          return;
        }
        await readBack(body, before, messageOf(caught));
        return;
      }
      if (!created?.id) {
        await readBack(body, before, 'Máy chủ không trả mã kỳ thi vừa tạo.');
        return;
      }
      await onCreated(created.id);
    } finally {
      setBusy(false);
    }
  };

  const checkAgain = async () => {
    if (pending?.kind !== 'unknown' || busy) return;
    setBusy(true);
    setError(null);
    try {
      await readBack(pending.body, pending.before, pending.failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title="Nhân bản kỳ thi"
      actions={<>
        {pending?.kind === 'unknown' && <Button disabled={busy} onClick={() => void checkAgain()}>Kiểm tra lại</Button>}
        {!pending && <Button disabled={!ready || busy} onClick={() => void submit()}>{busy ? 'Đang tạo…' : 'Tạo bản sao'}</Button>}
        <Button variant="secondary" disabled={busy} onClick={onClose}>{pending ? 'Xong' : 'Huỷ'}</Button>
      </>}
    >
      <p>Bản sao là một kỳ thi mới ở Nháp, chép cách thi, thời lượng và lớp của kỳ thi gốc. Không chép ngày giờ, đề, người thi, bài làm hay điểm: chọn lại ở bước Tổ chức.</p>
      {flag === 'loading' && <p role="status">Đang đọc cấu hình kỳ thi…</p>}
      {typeof flag === 'object' && <Notice kind="error" title="Chưa đọc được cấu hình kỳ thi">Thử lại sau ít phút. ({flag.error})</Notice>}
      {pending?.kind === 'appeared' && (
        <Notice kind="warning" title={`Máy chủ chưa xác nhận đã tạo bản sao, nhưng có kỳ thi mã "${pending.body.code}" vừa xuất hiện`}>
          Có thể đó là bản sao này, cũng có thể là kỳ thi người khác vừa tạo cùng mã. Không tạo thêm bản sao. <a href={`/admin/mock-tests/${encodeURIComponent(pending.id)}/setup`}>Mở kỳ thi mã &quot;{pending.body.code}&quot;</a> để kiểm tra.
          {pending.missing.length > 0 && <> Kỳ thi đó khác bản sao ở: {pending.missing.map(settingLabel).join(', ')}.</>} ({pending.failure})
        </Notice>
      )}
      {pending?.kind === 'unknown' && (
        <Notice kind="warning" title="Chưa biết bản sao đã được tạo hay chưa">
          Mã &quot;{pending.body.code}&quot; được giữ nguyên trong lúc kiểm tra; hộp thoại này không tạo thêm bản sao. Bấm &quot;Kiểm tra lại&quot;. Nếu vẫn không thấy, bấm &quot;Xong&quot;: danh sách tải lại, xem kỹ trước khi nhân bản lại. ({pending.failure})
        </Notice>
      )}
      <TextField label="Tên kỳ thi" value={title} maxLength={200} readOnlyReason={locked} onChange={(value) => setTitle(value)} />
      <TextField label="Mã kỳ thi mới" value={code} maxLength={64} hint="Mã không được trùng kỳ thi khác." readOnlyReason={locked} onChange={(value) => setCode(value)} />
      {fields === 'starts_at' && (
        <label className={styles.field}><span>Giờ bắt đầu (giờ Việt Nam), để trống thì đặt sau</span>
          <input type="datetime-local" value={startsAt} readOnly={Boolean(locked)} onChange={(event) => setStartsAt(event.target.value)} />
        </label>
      )}
      {fields === 'window' && (<>
        <div className={styles.row}>
          <label className={styles.field}><span>Mở từ (giờ Việt Nam)</span>
            <input type="datetime-local" value={openFrom} readOnly={Boolean(locked)} onChange={(event) => setOpenFrom(event.target.value)} />
          </label>
          <label className={styles.field}><span>Đến (giờ Việt Nam)</span>
            <input type="datetime-local" value={openUntil} readOnly={Boolean(locked)} onChange={(event) => setOpenUntil(event.target.value)} />
          </label>
        </div>
        <p className={styles.help}>Để trống thì đặt sau ở bước Tổ chức.</p>
      </>)}
      {error && <Notice kind="error">{error}</Notice>}
    </Dialog>
  );
}
