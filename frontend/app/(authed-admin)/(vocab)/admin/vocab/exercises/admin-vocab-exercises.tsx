'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Header,
  AdminV2Page,
  Button,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  EXERCISE_STATUSES,
  normalizeBulkAck,
  normalizeExerciseAck,
  normalizeExerciseList,
  normalizeGenerationAck,
  parseTargetWords,
  targetStatus,
} from '@/lib/admin-vocab-exercises-model.mjs';

import styles from './admin-vocab-exercises.module.css';

type Status = 'draft' | 'published' | 'rejected';
type Action = 'publish' | 'reject' | 'unpublish';
type Exercise = {
  id: string;
  exerciseType: 'D1';
  status: Status;
  contentPayload: Record<string, unknown>;
  sentence: string;
  answer: string;
  distractors: string[];
  payloadComplete: boolean;
  createdAt: string;
  reviewedAt: string;
};
type Snapshot = Record<Status, Exercise[]>;
type Notice = { kind: 'success' | 'warning' | 'error'; message: string };
type ConfirmState = { action: Action; items: Exercise[] };

const LIMIT = 200;
const EMPTY_SNAPSHOT: Snapshot = { draft: [], published: [], rejected: [] };
const STATUS_LABELS: Record<Status, string> = { draft: 'Bản nháp', published: 'Đã phát hành', rejected: 'Đã từ chối' };
const ACTION_LABELS: Record<Action, string> = { publish: 'Phát hành bài', reject: 'Từ chối bài', unpublish: 'Rút bài đã phát hành' };
const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');
const formatDate = (value: string) => value ? new Intl.DateTimeFormat('vi-VN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—';

export function AdminVocabExercises() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const requestedStatus = params?.get('status') ?? '';
  const initialStatus = EXERCISE_STATUSES.includes(requestedStatus) ? requestedStatus as Status : 'draft';
  const [status, setStatus] = useState<Status>(initialStatus);
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY_SNAPSHOT);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [confirmError, setConfirmError] = useState('');
  const [generateOpen, setGenerateOpen] = useState(false);
  const [wordsInput, setWordsInput] = useState('');
  const [generateCount, setGenerateCount] = useState('10');
  const [generateError, setGenerateError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const confirmBodyId = useId();
  const generateBodyId = useId();
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const generateCancelRef = useRef<HTMLButtonElement>(null);
  const sequence = useRef(0);
  const accountRef = useRef(profile.id);
  const mutationLock = useRef(false);
  accountRef.current = profile.id;

  const setStatusUrl = (next: Status) => {
    const url = new URL(window.location.href);
    url.searchParams.set('status', next);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const fetchSnapshot = useCallback(async () => {
    const entries = await Promise.all(EXERCISE_STATUSES.map(async (item) => {
      const value = normalizeExerciseList(
        await window.api.get<unknown>(`/admin/exercises?status=${item}&exercise_type=D1&limit=${LIMIT}`),
        item,
        LIMIT,
      );
      if (!value) throw new Error(`Backend trả về queue ${item} không đúng định dạng.`);
      return [item, value] as const;
    }));
    return Object.fromEntries(entries) as Snapshot;
  }, []);

  const loadSnapshot = useCallback(async (clearNotice = true) => {
    const requestId = ++sequence.current; const account = profile.id;
    setLoading(true); setLoadFailed(false); if (clearNotice) setNotice(null);
    try {
      const next = await fetchSnapshot();
      if (requestId !== sequence.current || account !== accountRef.current) return null;
      setSnapshot(next); setSelected(new Set());
      return next;
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) {
        setSnapshot(EMPTY_SNAPSHOT); setSelected(new Set()); setLoadFailed(true);
        setNotice({ kind: 'error', message: `Không tải được exercise queues: ${messageOf(caught)}` });
      }
      return null;
    } finally {
      if (requestId === sequence.current && account === accountRef.current) setLoading(false);
    }
  }, [fetchSnapshot, profile.id]);

  useEffect(() => {
    const admitted = EXERCISE_STATUSES.includes(requestedStatus) ? requestedStatus as Status : 'draft';
    if (requestedStatus !== admitted) setStatusUrl(admitted);
    mutationLock.current = false; setBusy(false); setStatus(admitted); setSnapshot(EMPTY_SNAPSHOT);
    setSelected(new Set()); setNotice(null); setConfirmState(null); setConfirmError('');
    setGenerateOpen(false); setWordsInput(''); setGenerateCount('10'); setGenerateError('');
    setLoadFailed(false);
    void loadSnapshot();
    return () => { sequence.current += 1; };
  }, [profile.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = snapshot[status];
  const selectedRows = useMemo(() => rows.filter((row) => selected.has(row.id)), [rows, selected]);
  const parsedWords = useMemo(() => parseTargetWords(wordsInput), [wordsInput]);
  const countLabel = (item: Status) => loadFailed ? '—' : snapshot[item].length === LIMIT ? `${LIMIT}+` : String(snapshot[item].length);

  const chooseStatus = (next: Status) => {
    if (loading || busy || next === status) return;
    setStatus(next); setSelected(new Set()); setNotice(null); setStatusUrl(next);
  };

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, current: Status) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = EXERCISE_STATUSES.indexOf(current);
    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? EXERCISE_STATUSES.length - 1
      : event.key === 'ArrowRight' ? (index + 1) % EXERCISE_STATUSES.length : (index - 1 + EXERCISE_STATUSES.length) % EXERCISE_STATUSES.length;
    const next = EXERCISE_STATUSES[nextIndex] as Status;
    chooseStatus(next);
    document.getElementById(`avv-exercises-tab-${next}`)?.focus();
  };

  const toggleRow = (id: string) => setSelected((current) => {
    const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next;
  });
  const toggleAll = () => setSelected(selected.size === rows.length ? new Set() : new Set(rows.map((row) => row.id)));

  const requestAction = (action: Action, items: Exercise[]) => {
    if (!items.length || loading || busy) return;
    setConfirmError(''); setConfirmState({ action, items });
  };

  const runAction = async () => {
    if (!confirmState || loading || mutationLock.current) return;
    const target = confirmState; const account = profile.id;
    mutationLock.current = true; setBusy(true); setConfirmError(''); setNotice(null);
    let writeAttempted = false; let writeAcked = false;
    try {
      const ids = target.items.map((item) => item.id);
      writeAttempted = true;
      if (ids.length === 1) {
        const ack = normalizeExerciseAck(
          await window.api.patch<unknown>(`/admin/exercises/${encodeURIComponent(ids[0])}/${target.action}`, {}),
          ids[0],
          target.action,
        );
        if (!ack) throw new Error('Backend không ACK đúng exercise/status vừa đổi.');
      } else {
        if (!['publish', 'reject'].includes(target.action)) throw new Error('Bulk action không hợp lệ.');
        const ack = normalizeBulkAck(
          await window.api.post<unknown>('/admin/exercises/bulk', { ids, action: target.action }),
          ids,
          target.action,
        );
        if (!ack) throw new Error('Backend không ACK trọn vẹn toàn bộ selection.');
      }
      writeAcked = true;
      const canonical = await fetchSnapshot();
      if (account !== accountRef.current) return;
      setSnapshot(canonical); setSelected(new Set()); setConfirmState(null);
      setNotice({ kind: 'success', message: `Đã ${ACTION_LABELS[target.action].toLowerCase()} ${ids.length} exercise và tải lại cả ba queue chuẩn từ backend.` });
    } catch (caught) {
      if (account !== accountRef.current) return;
      if (writeAttempted) {
        setSnapshot(EMPTY_SNAPSHOT); setSelected(new Set()); setConfirmState(null);
        setNotice({ kind: 'error', message: `${writeAcked ? 'Backend đã ACK nhưng canonical queues chưa tải lại được' : 'Không xác định status write đã tới backend hay chưa'}: ${messageOf(caught)} Hãy reload queue; không gửi lại action trước khi kiểm tra.` });
      } else setConfirmError(`Không thể thực hiện action: ${messageOf(caught)}`);
    } finally {
      mutationLock.current = false; if (account === accountRef.current) setBusy(false);
    }
  };

  const openGenerate = () => {
    if (loading || busy) return;
    setWordsInput(''); setGenerateCount('10'); setGenerateError(''); setGenerateOpen(true); setNotice(null);
  };

  const runGenerate = async () => {
    if (loading || mutationLock.current) return;
    const count = Number(generateCount);
    if (!parsedWords.length) { setGenerateError('Cần ít nhất một target word.'); return; }
    if (parsedWords.length > 100) { setGenerateError('Tối đa 100 target words cho một request.'); return; }
    if (!Number.isInteger(count) || count < 1 || count > 100) { setGenerateError('Số draft phải là số nguyên từ 1 đến 100.'); return; }
    const account = profile.id; mutationLock.current = true; setBusy(true); setGenerateError(''); setNotice(null);
    let writeAttempted = false; let writeAcked = false;
    try {
      writeAttempted = true;
      const ack = normalizeGenerationAck(
        await window.api.post<unknown>('/admin/exercises/d1/generate-batch', { words: parsedWords, count }),
        parsedWords,
        count,
      );
      if (!ack) throw new Error('Backend không trả về summary generation đúng contract.');
      writeAcked = true;
      const canonical = await fetchSnapshot();
      if (account !== accountRef.current) return;
      setSnapshot(canonical); setSelected(new Set()); setGenerateOpen(false); setWordsInput('');
      setNotice({
        kind: ack.status === 'partial' ? 'warning' : 'success',
        message: `${ack.message} Đã đọc lại queue draft canonical. Job ${ack.jobId}; chi phí ước tính $${ack.estimatedCostUsd.toFixed(4)}.`,
      });
    } catch (caught) {
      if (account !== accountRef.current) return;
      if (writeAttempted) {
        setSnapshot(EMPTY_SNAPSHOT); setSelected(new Set()); setGenerateOpen(false); setWordsInput('');
        setNotice({ kind: 'error', message: `${writeAcked ? 'Backend đã ACK generation nhưng queue readback chưa hoàn tất' : 'Không xác định Gemini request đã hoàn tất hay chưa'}: ${messageOf(caught)} Đây là write có chi phí; reload Draft và không tự động gửi lại.` });
      } else setGenerateError(`Không thể generate: ${messageOf(caught)}`);
    } finally {
      mutationLock.current = false; if (account === accountRef.current) setBusy(false);
    }
  };

  return <AdminV2Page className={cx('avv-exercises-console', styles.shell)}>
    <AdminV2Header
      backHref="/admin/vocab"
      backLabel="← Không gian Từ vựng"
      eyebrow="Kho bài tập chung · D1"
      title="Kho bài tập Từ vựng"
      subtitle="Duyệt bản nháp trước khi phát hành. Đây là kho chung, tách biệt với câu D1 cá nhân hoá trong phần Curation."
      actions={
        <div className={styles.heroActions}>
          <Button variant="secondary" disabled={busy || loading} onClick={() => void loadSnapshot()}>↻ Làm mới</Button>
          <Button variant="primary" disabled={busy || loading} onClick={openGenerate}>+ Generate batch</Button>
        </div>
      }
    />

    {notice ? <p className={cx(styles.banner, notice.kind === 'error' ? styles.bannerError : notice.kind === 'warning' ? styles.bannerWarning : styles.bannerSuccess)} role={notice.kind === 'success' ? 'status' : 'alert'}>{notice.message}</p> : null}

    <section className={styles.board}>
      <div className={styles.tabs} role="tablist" aria-label="Lọc exercise theo trạng thái">
        {EXERCISE_STATUSES.map((item) => <button id={`avv-exercises-tab-${item}`} key={item} role="tab" aria-selected={status === item} tabIndex={status === item ? 0 : -1} className={cx(styles.tabBtn, status === item && styles.tabBtnActive)} type="button" disabled={loading || busy} onClick={() => chooseStatus(item as Status)} onKeyDown={(event) => onTabKeyDown(event, item as Status)}><span>{STATUS_LABELS[item as Status]}</span><b>{countLabel(item as Status)}</b></button>)}
      </div>

      <div className={styles.bulkBar}>
        <label className={styles.checkLabel}><input type="checkbox" checked={rows.length > 0 && selected.size === rows.length} ref={(node) => { if (node) node.indeterminate = selected.size > 0 && selected.size < rows.length; }} disabled={loading || busy || !rows.length} onChange={toggleAll} />Chọn toàn bộ queue đang hiển thị</label>
        <span>{selected.size ? `${selected.size} exercise đã chọn` : 'Chưa chọn exercise'}</span>
        <div className={styles.bulkActions}><Button variant="secondary" size="sm" disabled={loading || busy || !selectedRows.length} onClick={() => requestAction('publish', selectedRows)}>Phát hành bài ({selectedRows.length})</Button><Button variant="danger" size="sm" disabled={loading || busy || !selectedRows.length} onClick={() => requestAction('reject', selectedRows)}>Từ chối bài ({selectedRows.length})</Button></div>
      </div>

      <p className={styles.cap}>Chọn tab để xem bài theo trạng thái; thao tác phát hành chỉ thực hiện qua nút “Phát hành bài” và bước xác nhận. Mỗi nhóm hiển thị tối đa {LIMIT} bài mới nhất; “{LIMIT}+” nghĩa là có thể còn bài ngoài danh sách hiện tại.</p>
      {loading ? <div className={styles.state}>Đang tải đồng thời ba queue chuẩn…</div> : loadFailed ? (
        <div className={styles.state}>
          <strong>Chưa tải được ba queue chuẩn</strong>
          <p>Dữ liệu tạm bị xoá để tránh thao tác trên snapshot cũ. Hãy thử tải lại.</p>
          <Button variant="secondary" disabled={busy || loading} onClick={() => void loadSnapshot()}>Thử lại</Button>
        </div>
      ) : rows.length === 0 ? <div className={styles.state}>Không có exercise trong queue {STATUS_LABELS[status]}.</div> : <div className={styles.tableWrap}><table className={cx('avv-exercises-table', styles.table)}><thead><tr><th><span className="sr-only">Chọn</span></th><th>Câu hỏi</th><th>Đáp án</th><th>Duyệt bài</th><th><span className="sr-only">Thao tác</span></th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td data-label="Chọn"><input aria-label={`Chọn exercise ${row.id}`} type="checkbox" checked={selected.has(row.id)} disabled={loading || busy} onChange={() => toggleRow(row.id)} /></td><td data-label="Câu hỏi"><strong>{row.sentence || '(thiếu câu hỏi)'}</strong><small>{row.id}</small>{!row.payloadComplete ? <span className={cx(styles.chip, styles.chipWarn)}>dữ liệu câu hỏi chưa đầy đủ</span> : null}</td><td data-label="Đáp án"><strong>{row.answer || '(thiếu đáp án/từ vựng)'}</strong><small>{row.distractors.length ? `Phương án nhiễu: ${row.distractors.join(', ')}` : 'Thiếu phương án nhiễu'}</small></td><td data-label="Duyệt bài"><span className={cx(styles.chip, row.status === 'published' ? styles.chipOk : row.status === 'rejected' ? styles.chipWarn : undefined)}>{STATUS_LABELS[row.status]}</span><small>{row.reviewedAt ? `Đã duyệt ${formatDate(row.reviewedAt)}` : `Tạo ${formatDate(row.createdAt)}`}</small></td><td className={styles.rowActions}>{row.status === 'published' ? <Button variant="secondary" size="sm" disabled={loading || busy} onClick={() => requestAction('unpublish', [row])}>Rút bài đã phát hành</Button> : <><Button variant="secondary" size="sm" disabled={loading || busy} onClick={() => requestAction('publish', [row])}>Phát hành bài</Button>{row.status === 'draft' ? <Button variant="danger" size="sm" disabled={loading || busy} onClick={() => requestAction('reject', [row])}>Từ chối bài</Button> : null}</>}</td></tr>)}</tbody></table></div>}
    </section>

    <AdminV2Dialog
      open={confirmState !== null}
      tone={confirmState?.action === 'reject' ? 'warning' : 'default'}
      eyebrow="Thay đổi trạng thái bài"
      title={confirmState ? `${ACTION_LABELS[confirmState.action]} ${confirmState.items.length} exercise?` : 'Xác nhận thao tác'}
      describedBy={confirmBodyId}
      initialFocusRef={confirmCancelRef}
      busy={busy}
      onClose={() => { if (!loading && !busy) { setConfirmState(null); setConfirmError(''); } }}
      actions={
        <>
          <Button ref={confirmCancelRef} variant="secondary" disabled={loading || busy} onClick={() => { setConfirmState(null); setConfirmError(''); }}>Hủy</Button>
          <Button variant={confirmState?.action === 'reject' ? 'danger' : 'primary'} disabled={loading} loading={busy} loadingLabel="Đang xác minh…" onClick={() => void runAction()}>Xác nhận</Button>
        </>
      }
    >
      {confirmState ? (
        <div className={styles.dialogStack}>
          <p id={confirmBodyId} className={styles.dialogBody}>Backend sẽ chuyển selection sang <strong>{STATUS_LABELS[targetStatus(confirmState.action) as Status]}</strong>. Sau khi máy chủ xác nhận, cả ba nhóm sẽ được tải lại trước khi báo hoàn tất.</p>
          <div className={styles.confirmList}>{confirmState.items.slice(0, 8).map((item) => <span key={item.id}>{item.answer || item.id}</span>)}{confirmState.items.length > 8 ? <span>+{confirmState.items.length - 8} exercise khác</span> : null}</div>
          {confirmError ? <p className={cx(styles.banner, styles.bannerError)} role="alert">{confirmError}</p> : null}
        </div>
      ) : null}
    </AdminV2Dialog>

    <AdminV2Dialog
      open={generateOpen}
      size="md"
      eyebrow="Gemini · synchronous chunks"
      title="Generate D1 drafts"
      describedBy={generateBodyId}
      initialFocusRef={generateCancelRef}
      busy={busy}
      onClose={() => { if (!busy) { setGenerateOpen(false); setGenerateError(''); } }}
      actions={
        <>
          <Button ref={generateCancelRef} variant="secondary" disabled={busy} onClick={() => { setGenerateOpen(false); setGenerateError(''); }}>Hủy</Button>
          <Button variant="primary" loading={busy} loadingLabel="Đang chờ Gemini…" onClick={() => void runGenerate()}>Generate và chờ kết quả</Button>
        </>
      }
    >
      <div className={styles.dialogStack}>
        <p id={generateBodyId} className={styles.dialogBody}>Request chạy đồng bộ theo chunk 10 từ và có thể mất gần 120 giây. Giữ tab mở; hệ thống có thể trả về kết quả <strong>partial</strong>. Không tự động retry vì đây là thao tác có chi phí.</p>
        <label className={styles.field}>Target words<textarea value={wordsInput} disabled={busy} placeholder="mitigate, sustainable, leverage" onChange={(event) => setWordsInput(event.target.value)} /></label>
        <div className={styles.generateMeta}><label className={styles.field}>Số draft<input type="number" min="1" max="100" value={generateCount} disabled={busy} onChange={(event) => setGenerateCount(event.target.value)} /></label><div><span>Target duy nhất</span><strong>{parsedWords.length}</strong></div><div><span>Chi phí ước tính</span><strong>${(Math.max(0, Number(generateCount) || 0) * 0.0005).toFixed(4)}</strong></div></div>
        {busy ? <p className={cx(styles.banner, styles.bannerWarning)} role="status">Gemini đang tạo và ghi từng chunk. Không đóng tab hoặc gửi lại request.</p> : null}
        {generateError ? <p className={cx(styles.banner, styles.bannerError)} role="alert">{generateError}</p> : null}
      </div>
    </AdminV2Dialog>
  </AdminV2Page>;
}
