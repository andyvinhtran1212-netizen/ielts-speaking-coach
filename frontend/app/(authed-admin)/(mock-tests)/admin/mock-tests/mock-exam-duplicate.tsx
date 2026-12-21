'use client';

// MOCK-EXAM-DUPLICATE-1 (item 376, D-404): "Nhân bản kỳ thi". Creates a new
// draft through POST /admin/mock-exams with the source's settings only (see
// lib/mock-exam-duplicate-model.mjs); the list reads the API again afterwards.

import { useEffect, useState } from 'react';

import { Button, Dialog, Notice, TextField } from '@/components/ui';
import { messageOf } from '@/components/admin-directory-ui';
import { getBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import { buildDuplicateBody, duplicateDateFields, duplicateTitle } from '@/lib/mock-exam-duplicate-model.mjs';
import { newExamCode } from '@/lib/mock-exam-org-model.mjs';

import styles from './mock-exam-org.module.css';

type ApiError = Error & { status?: number; code?: string | null };
type Flag = 'loading' | 'on' | 'off' | { error: string };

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
  const sourceId = typeof source?.id === 'string' ? source.id : null;

  useEffect(() => {
    if (!source || !sourceId) return;
    let dead = false;
    setCode(newExamCode());
    setTitle(duplicateTitle(source));
    setStartsAt(''); setOpenFrom(''); setOpenUntil('');
    setError(null);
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
  const fields = ready ? duplicateDateFields(source, flag === 'on') : null;

  const submit = async () => {
    if (!ready || busy) return;
    const built = buildDuplicateBody(source, { code, title, startsAt, openFrom, openUntil }, flag === 'on');
    if (!built.ok) { setError(built.error); return; }
    setBusy(true);
    setError(null);
    try {
      const created = await postBrowserJsonAt(EXAMS_PATH, EXAMS_PATH, built.value);
      if (!created?.id) throw new Error('Máy chủ không trả mã kỳ thi vừa tạo.');
      await onCreated(created.id);
    } catch (caught) {
      const failure = caught as ApiError;
      // A taken code is a 409 and nothing was created: ask for another code.
      setError(failure.status === 409 && failure.code !== 'audiences_disabled'
        ? `Mã "${code.trim()}" đã có kỳ thi khác dùng. Nhập mã khác. (${messageOf(caught)})`
        : messageOf(caught));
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
        <Button disabled={!ready || busy} onClick={() => void submit()}>{busy ? 'Đang tạo…' : 'Tạo bản sao'}</Button>
        <Button variant="secondary" disabled={busy} onClick={onClose}>Huỷ</Button>
      </>}
    >
      <p>Bản sao là một kỳ thi mới ở Nháp, chép cách thi, thời lượng và lớp của kỳ thi gốc. Không chép ngày giờ, đề, người thi, bài làm hay điểm: chọn lại ở bước Tổ chức.</p>
      {flag === 'loading' && <p role="status">Đang đọc cấu hình kỳ thi…</p>}
      {typeof flag === 'object' && <Notice kind="error" title="Chưa đọc được cấu hình kỳ thi">Thử lại sau ít phút. ({flag.error})</Notice>}
      <TextField label="Tên kỳ thi" value={title} maxLength={200} onChange={(value) => setTitle(value)} />
      <TextField label="Mã kỳ thi mới" value={code} maxLength={64} hint="Mã không được trùng kỳ thi khác." onChange={(value) => setCode(value)} />
      {fields === 'starts_at' && (
        <label className={styles.field}><span>Giờ bắt đầu (giờ Việt Nam), để trống thì đặt sau</span>
          <input type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} />
        </label>
      )}
      {fields === 'window' && (<>
        <div className={styles.row}>
          <label className={styles.field}><span>Mở từ (giờ Việt Nam)</span>
            <input type="datetime-local" value={openFrom} onChange={(event) => setOpenFrom(event.target.value)} />
          </label>
          <label className={styles.field}><span>Đến (giờ Việt Nam)</span>
            <input type="datetime-local" value={openUntil} onChange={(event) => setOpenUntil(event.target.value)} />
          </label>
        </div>
        <p className={styles.help}>Để trống thì đặt sau ở bước Tổ chức.</p>
      </>)}
      {error && <Notice kind="error">{error}</Notice>}
    </Dialog>
  );
}
