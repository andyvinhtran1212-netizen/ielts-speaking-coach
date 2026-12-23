'use client';

import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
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
  D1_ACTIVE_FILTERS,
  D1_SOURCES,
  d1Query,
  isUuid,
  normalizeD1ListPayload,
  normalizeD1PatchAck,
} from '@/lib/admin-vocab-curation-model.mjs';

import styles from './admin-vocab-d1-curation.module.css';

type D1Row = {
  id: string;
  userId: string;
  vocabularyId: string;
  contextSentence: string;
  targetAnswer: string;
  acceptableVariants: string[];
  hint: string;
  sourceEvidenceSubstring: string;
  generatedBy: 'haiku' | 'gemini' | 'fallback_evidence';
  generatedAt: string;
  isActive: boolean;
  attemptCount: number;
  lastUsedAt: string;
  createdAt: string;
  headword: string;
};
type Filters = { source: string; active: string; userId: string };
type EditDraft = { contextSentence: string; targetAnswer: string; hint: string };
type Notice = { kind: 'success' | 'error'; message: string };

const PAGE_LIMIT = 50;
const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');
const formatDate = (value: string) => {
  const date = new Date(value);
  return !value || Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' });
};

function initialFilters(params: ReturnType<typeof useSearchParams>): Filters {
  const source = params?.get('source') ?? '';
  const active = params?.get('active') ?? 'true';
  const userId = params?.get('user_id') ?? '';
  return {
    source: D1_SOURCES.includes(source) ? source : '',
    active: D1_ACTIVE_FILTERS.includes(active) ? active : 'true',
    userId,
  };
}

function mergeRows(current: D1Row[], incoming: D1Row[]) {
  const merged = new Map(current.map((row) => [row.id, row]));
  incoming.forEach((row) => merged.set(row.id, row));
  return [...merged.values()];
}

export function AdminVocabD1Curation() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const firstFilters = initialFilters(params);
  const [draftFilters, setDraftFilters] = useState<Filters>(firstFilters);
  const [filters, setFilters] = useState<Filters>(firstFilters);
  const [rows, setRows] = useState<D1Row[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const [archiveRow, setArchiveRow] = useState<D1Row | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const archiveBodyId = useId();
  const archiveCancelRef = useRef<HTMLButtonElement>(null);
  const sequence = useRef(0);
  const accountRef = useRef(profile.id);
  const mutationLock = useRef(false);
  accountRef.current = profile.id;

  const readList = useCallback(async (target: Filters, offset = 0, append = false) => {
    const query = d1Query({ ...target, offset, limit: PAGE_LIMIT });
    if (!query) {
      setError('Bộ lọc không hợp lệ. User ID phải là UUID nếu được nhập.');
      return false;
    }
    const requestId = ++sequence.current;
    const account = profile.id;
    if (append) setLoadingMore(true); else setLoading(true);
    setError(null);
    try {
      const payload = normalizeD1ListPayload(await window.api.get<unknown>(`/admin/vocab/d1-questions?${query}`));
      if (!payload) throw new Error('Backend trả về danh sách D1 không đúng định dạng.');
      if (requestId !== sequence.current || account !== accountRef.current) return false;
      setRows((current) => append ? mergeRows(current, payload.items as D1Row[]) : payload.items as D1Row[]);
      setTotal(payload.total);
      return true;
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) setError(`Không tải được D1 Curation: ${messageOf(caught)}`);
      return false;
    } finally {
      if (requestId === sequence.current && account === accountRef.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [profile.id]);

  useEffect(() => {
    setRows([]); setTotal(0); setNotice(null); setEditingId(null); setEditDraft(null);
    void readList(filters);
    return () => { sequence.current += 1; };
  }, [filters, profile.id, readList]);

  const applyFilters = () => {
    if (mutationLock.current) return;
    const userId = draftFilters.userId.trim();
    if (userId && !isUuid(userId)) {
      setError('User ID phải là UUID hợp lệ.');
      return;
    }
    const next = { ...draftFilters, userId };
    const url = new URL(window.location.href);
    for (const key of ['source', 'active', 'user_id']) url.searchParams.delete(key);
    if (next.source) url.searchParams.set('source', next.source);
    if (next.active) url.searchParams.set('active', next.active);
    if (next.userId) url.searchParams.set('user_id', next.userId);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    setFilters(next);
  };

  const resetFilters = () => {
    if (mutationLock.current) return;
    const next = { source: '', active: 'true', userId: '' };
    setDraftFilters(next); setFilters(next);
    window.history.replaceState(null, '', window.location.pathname);
  };

  const startEdit = (row: D1Row) => {
    setEditingId(row.id);
    setEditDraft({ contextSentence: row.contextSentence, targetAnswer: row.targetAnswer, hint: row.hint });
    setNotice(null);
  };

  const refreshAfterWrite = async () => {
    setRows([]); setTotal(0);
    return readList(filters, 0, false);
  };

  const patchRow = async (row: D1Row, body: Record<string, unknown>, fields: string[], successMessage: string) => {
    if (mutationLock.current) return;
    mutationLock.current = true; setBusyId(row.id); setNotice(null);
    const account = profile.id;
    try {
      const result = await window.api.patch<unknown>(`/admin/vocab/d1-questions/${encodeURIComponent(row.id)}`, body);
      if (!normalizeD1PatchAck(result, row.id, fields)) throw new Error('Backend không xác nhận đúng các trường đã cập nhật.');
      if (account !== accountRef.current) return;
      if (!await refreshAfterWrite()) throw new Error('Write đã ACK nhưng canonical readback thất bại. Hãy tải lại trước khi thao tác tiếp.');
      setEditingId(null); setEditDraft(null);
      setNotice({ kind: 'success', message: successMessage });
    } catch (caught) {
      if (account === accountRef.current) setNotice({ kind: 'error', message: `Không xác nhận được trạng thái D1: ${messageOf(caught)}` });
    } finally {
      mutationLock.current = false;
      if (account === accountRef.current) setBusyId(null);
    }
  };

  const saveEdit = async (row: D1Row) => {
    if (!editDraft) return;
    const body = {
      context_sentence: editDraft.contextSentence.trim(),
      target_answer: editDraft.targetAnswer.trim(),
      hint: editDraft.hint.trim(),
    };
    if (!body.context_sentence || !body.target_answer) {
      setNotice({ kind: 'error', message: 'Context sentence và target answer không được trống.' });
      return;
    }
    await patchRow(row, body, ['context_sentence', 'target_answer', 'hint'], 'Đã lưu và tải lại danh sách D1 chuẩn từ backend.');
  };

  const archive = async () => {
    const row = archiveRow;
    if (!row || mutationLock.current) return;
    mutationLock.current = true; setBusyId(row.id); setNotice(null); setArchiveError(null);
    const account = profile.id;
    let acknowledged = false;
    try {
      await window.api.delete(`/admin/vocab/d1-questions/${encodeURIComponent(row.id)}`);
      acknowledged = true;
      if (account !== accountRef.current) return;
      setArchiveRow(null);
      if (!await refreshAfterWrite()) throw new Error('Delete đã trả về nhưng canonical readback thất bại. Hãy tải lại trước khi thao tác tiếp.');
      setNotice({ kind: 'success', message: 'Đã archive và tải lại danh sách D1 chuẩn từ backend.' });
    } catch (caught) {
      if (account === accountRef.current) {
        const message = `Không xác nhận được trạng thái archive: ${messageOf(caught)}`;
        if (acknowledged) setNotice({ kind: 'error', message }); else setArchiveError(message);
      }
    } finally {
      mutationLock.current = false;
      if (account === accountRef.current) setBusyId(null);
    }
  };

  return (
    <AdminV2Page className={cx('avv-console-shell', styles.shell)}>
      <AdminV2Header
        backHref="/admin/vocab"
        backLabel="← Không gian từ vựng"
        eyebrow="Kiểm duyệt cá nhân hoá"
        title="D1 Curation"
        subtitle="Rà soát câu điền từ theo đúng nguồn sinh, dữ liệu sử dụng và trạng thái lưu tại máy chủ."
        actions={
          <div className={styles.countCard}>
            <span>Đang hiển thị</span>
            <strong>{error ? '—' : `${rows.length}/${total}`}</strong>
          </div>
        }
      />

      <form className={styles.filterbar} onSubmit={(event) => { event.preventDefault(); applyFilters(); }}>
        <label className={styles.field}>Source<select aria-label="Source" disabled={!!busyId} value={draftFilters.source} onChange={(event) => setDraftFilters((current) => ({ ...current, source: event.target.value }))}><option value="">Tất cả</option><option value="haiku">Haiku</option><option value="gemini">Gemini</option><option value="fallback_evidence">Dữ liệu dự phòng cần xem</option></select></label>
        <label className={styles.field}>Trạng thái<select aria-label="Trạng thái" disabled={!!busyId} value={draftFilters.active} onChange={(event) => setDraftFilters((current) => ({ ...current, active: event.target.value }))}><option value="">Tất cả</option><option value="true">Đang hoạt động</option><option value="false">Đã lưu trữ</option></select></label>
        <label className={styles.field}>User ID<input aria-label="User ID" disabled={!!busyId} value={draftFilters.userId} onChange={(event) => setDraftFilters((current) => ({ ...current, userId: event.target.value }))} placeholder="UUID (tuỳ chọn)" /></label>
        <div className={styles.filterActions}><Button variant="secondary" disabled={!!busyId} onClick={resetFilters}>Reset</Button><Button variant="primary" type="submit" disabled={!!busyId}>Tìm kiếm</Button></div>
      </form>

      {notice ? <p className={cx(styles.banner, notice.kind === 'error' ? styles.bannerError : styles.bannerSuccess)} role="status">{notice.message}</p> : null}
      {error ? <p className={cx(styles.banner, styles.bannerError)} role="alert">{error}</p> : null}
      {loading ? <div className={styles.state}>Đang tải danh sách D1…</div> : error && rows.length === 0 ? (
        <div className={styles.state}>
          <strong>Chưa tải được danh sách D1</strong>
          <p>Không thể xác nhận số lượng câu hỏi khi máy chủ chưa trả kết quả hợp lệ.</p>
          <Button variant="secondary" disabled={!!busyId} onClick={() => void readList(filters)}>Thử lại</Button>
        </div>
      ) : rows.length === 0 ? <div className={styles.state}>Không có câu hỏi phù hợp với bộ lọc.</div> : (
        <div className={styles.tableWrap}>
          <table className={cx('avv-d1-table', styles.table)}>
            <thead><tr><th>Từ / ngữ cảnh</th><th>Đáp án</th><th>Nguồn</th><th>Số lượt làm</th><th>Trạng thái</th><th>Ngày tạo</th><th><span className="sr-only">Thao tác</span></th></tr></thead>
            <tbody>{rows.map((row) => {
              const editing = editingId === row.id && editDraft;
              return <Fragment key={row.id}>
                <tr>
                  <td data-label="Từ / ngữ cảnh"><strong>{row.headword || '—'}</strong><p className={styles.monoCopy}>{row.contextSentence}</p><small>Học viên {row.userId}</small></td>
                  <td data-label="Đáp án"><strong data-vocab-target="" className={styles.target}>{row.targetAnswer}</strong>{row.hint ? <small>Gợi ý: {row.hint}</small> : null}</td>
                  <td data-label="Nguồn"><span className={cx(styles.chip, row.generatedBy === 'fallback_evidence' ? styles.chipWarn : styles.chipOk)}>{row.generatedBy === 'fallback_evidence' ? 'dự phòng' : row.generatedBy}</span></td>
                  <td data-label="Số lượt làm">{row.attemptCount}</td>
                  <td data-label="Trạng thái"><span className={cx(styles.chip, row.isActive ? styles.chipOk : undefined)}>{row.isActive ? 'đang hoạt động' : 'đã lưu trữ'}</span></td>
                  <td data-label="Ngày tạo">{formatDate(row.createdAt)}</td>
                  <td className={styles.rowActions}><Button variant="secondary" size="sm" disabled={!!busyId} onClick={() => startEdit(row)}>Sửa</Button>{row.isActive ? <Button variant="danger" size="sm" disabled={!!busyId} onClick={() => { setArchiveError(null); setArchiveRow(row); }}>Archive</Button> : <Button variant="secondary" size="sm" disabled={!!busyId} onClick={() => void patchRow(row, { is_active: true }, ['is_active'], 'Đã khôi phục và tải lại danh sách D1 chuẩn từ backend.')}>Khôi phục</Button>}</td>
                </tr>
                {editing ? <tr className={styles.editRow}><td colSpan={7}><div className={styles.editGrid}><label className={styles.field}>Câu ngữ cảnh<textarea value={editDraft.contextSentence} onChange={(event) => setEditDraft((current) => current ? { ...current, contextSentence: event.target.value } : current)} /></label><label className={styles.field}>Target answer<input value={editDraft.targetAnswer} onChange={(event) => setEditDraft((current) => current ? { ...current, targetAnswer: event.target.value } : current)} /></label><label className={styles.field}>Gợi ý<input value={editDraft.hint} onChange={(event) => setEditDraft((current) => current ? { ...current, hint: event.target.value } : current)} /></label><div className={styles.readonlyMeta}><span>Mã từ vựng</span><code>{row.vocabularyId}</code><span>Thời gian sinh</span><strong>{formatDate(row.generatedAt)}</strong></div></div><div className={styles.editActions}><Button variant="secondary" disabled={busyId === row.id} onClick={() => { setEditingId(null); setEditDraft(null); }}>Đóng</Button><Button variant="primary" loading={busyId === row.id} loadingLabel="Đang xác minh…" onClick={() => void saveEdit(row)}>Lưu thay đổi</Button></div></td></tr> : null}
              </Fragment>;
            })}</tbody>
          </table>
        </div>
      )}
      {!loading && rows.length < total ? <Button variant="secondary" className={styles.loadMore} loading={loadingMore} loadingLabel="Đang tải…" onClick={() => void readList(filters, rows.length, true)}>Tải thêm</Button> : null}

      <AdminV2Dialog
        open={archiveRow !== null}
        tone="warning"
        eyebrow="Xóa mềm"
        title="Archive câu hỏi D1?"
        describedBy={archiveBodyId}
        initialFocusRef={archiveCancelRef}
        busy={!!busyId}
        onClose={() => { if (!busyId) { setArchiveRow(null); setArchiveError(null); } }}
        actions={
          <>
            <Button ref={archiveCancelRef} variant="secondary" disabled={!!busyId} onClick={() => { setArchiveRow(null); setArchiveError(null); }}>Hủy</Button>
            <Button variant="danger" loading={!!busyId} loadingLabel="Đang xác minh…" onClick={() => void archive()}>Archive</Button>
          </>
        }
      >
        <div className={styles.dialogStack}>
          <p id={archiveBodyId} className={styles.dialogBody}>Lịch sử làm bài vẫn được giữ. Câu hỏi sẽ ngừng xuất hiện trong nhóm đang hoạt động sau khi máy chủ xác nhận.</p>
          <strong>{archiveRow?.headword || archiveRow?.targetAnswer}</strong>
          {archiveError ? <p className={cx(styles.banner, styles.bannerError)} role="alert">{archiveError}</p> : null}
        </div>
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
