'use client';

// MOCK-EXAM-DUPLICATE-1 (item 376, D-404): "Nhân bản kỳ thi". Creates a new
// draft through POST /admin/mock-exams with the source's settings only (see
// lib/mock-exam-duplicate-model.mjs); the list reads the API again afterwards.

import { useEffect, useState } from 'react';

import { Button, Dialog, Notice, TextField } from '@/components/ui';
import { messageOf } from '@/components/admin-directory-ui';
import { getBrowserJsonAt, patchBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import {
  buildDuplicateBody,
  duplicateDateFields,
  duplicateTitle,
  missingSettings,
  missingSettingsPatch,
  settingLabel,
} from '@/lib/mock-exam-duplicate-model.mjs';
import { newExamCode } from '@/lib/mock-exam-org-model.mjs';

import styles from './mock-exam-org.module.css';

type ApiError = Error & { status?: number; code?: string | null };
type Flag = 'loading' | 'on' | 'off' | { error: string };
type Row = Record<string, unknown>;
type Body = Record<string, unknown> & { code: string };
// After a failed create: the draft that exists under the issued code but lacks
// some copied settings, or an outcome we could not read back yet.
type Pending =
  | { kind: 'partial'; id: string; body: Body; missing: string[] }
  | { kind: 'unknown'; body: Body; before: Set<string>; failure: string };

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
  const fields = ready ? duplicateDateFields(source, flag === 'on') : null;

  // Read the list again and decide what the failed create left behind. A
  // draft under the issued code that was not there before is ours: the API
  // may have committed it and then failed the follow-up write (skills, dates)
  // or lost the response. Never invite a new code while that is possible.
  const reconcile = async (body: Body, before: Set<string>, failure: unknown) => {
    let exams: Row[];
    try {
      exams = await readExams();
    } catch (caught) {
      setPending({ kind: 'unknown', body, before, failure: messageOf(failure) });
      setError(`Không đọc lại được danh sách để biết bản sao đã được tạo chưa. (${messageOf(caught)})`);
      return;
    }
    const mine = exams.find((row) => row.code === body.code && !before.has(row.id as string));
    if (!mine) {
      setPending(null);
      const taken = (failure as ApiError).status === 409 && (failure as ApiError).code !== 'audiences_disabled';
      setError(taken
        ? `Mã "${body.code}" đã có kỳ thi khác dùng. Nhập mã khác. (${messageOf(failure)})`
        : `Chưa tạo được bản sao. ${messageOf(failure)}`);
      return;
    }
    const missing = missingSettings(body, mine);
    if (missing.length === 0) {
      setPending(null);
      await onCreated(mine.id as string);
      return;
    }
    setPending({ kind: 'partial', id: mine.id as string, body, missing });
    setError(null);
  };

  const submit = async () => {
    if (!ready || busy || pending) return;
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
        await reconcile(body, before, caught);
        return;
      }
      if (!created?.id) {
        await reconcile(body, before, new Error('Máy chủ không trả mã kỳ thi vừa tạo.'));
        return;
      }
      await onCreated(created.id);
    } finally {
      setBusy(false);
    }
  };

  // Store the settings the committed draft is missing, then read it back.
  const finish = async () => {
    if (!pending || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (pending.kind === 'partial') {
        const patch = missingSettingsPatch(pending.body, pending.missing);
        try {
          if (Object.keys(patch).length) {
            await patchBrowserJsonAt('/admin/mock-exams/{exam_id}', `/admin/mock-exams/${encodeURIComponent(pending.id)}`, patch);
          }
        } catch (caught) {
          setError(`Chưa lưu được cài đặt còn thiếu. ${messageOf(caught)}`);
          return;
        }
        await reconcile(pending.body, new Set(), new Error('Bản sao chưa đủ cài đặt.'));
      } else {
        await reconcile(pending.body, pending.before, new Error(pending.failure));
      }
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
        {pending
          ? <Button disabled={busy} onClick={() => void finish()}>{pending.kind === 'partial' ? 'Lưu cài đặt còn thiếu' : 'Kiểm tra lại'}</Button>
          : <Button disabled={!ready || busy} onClick={() => void submit()}>{busy ? 'Đang tạo…' : 'Tạo bản sao'}</Button>}
        <Button variant="secondary" disabled={busy} onClick={onClose}>Huỷ</Button>
      </>}
    >
      <p>Bản sao là một kỳ thi mới ở Nháp, chép cách thi, thời lượng và lớp của kỳ thi gốc. Không chép ngày giờ, đề, người thi, bài làm hay điểm: chọn lại ở bước Tổ chức.</p>
      {flag === 'loading' && <p role="status">Đang đọc cấu hình kỳ thi…</p>}
      {typeof flag === 'object' && <Notice kind="error" title="Chưa đọc được cấu hình kỳ thi">Thử lại sau ít phút. ({flag.error})</Notice>}
      {pending?.kind === 'partial' && (
        <Notice kind="warning" title={`Bản sao mã "${pending.body.code}" đã được tạo ở Nháp nhưng chưa đủ cài đặt`}>
          Chưa lưu: {pending.missing.map(settingLabel).join(', ')}. Bấm &quot;Lưu cài đặt còn thiếu&quot; hoặc <a href={`/admin/mock-tests/${encodeURIComponent(pending.id)}/setup`}>mở bản nháp</a> để sửa. Không tạo bản sao thứ hai.
        </Notice>
      )}
      {pending?.kind === 'unknown' && (
        <Notice kind="warning" title="Chưa biết bản sao đã được tạo hay chưa">
          Bấm &quot;Kiểm tra lại&quot; trước khi tạo tiếp, để không có hai bản sao. ({pending.failure})
        </Notice>
      )}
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
