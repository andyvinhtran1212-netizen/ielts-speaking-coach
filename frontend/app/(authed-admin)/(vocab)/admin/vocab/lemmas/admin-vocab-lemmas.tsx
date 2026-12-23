'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  AdminV2StatusBanner,
  Button,
  Notice,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  LEMMA_POS_TAGS,
  isUuid,
  lemmaQuery,
  normalizeLemmaCreateAck,
  normalizeLemmaListPayload,
} from '@/lib/admin-vocab-curation-model.mjs';

import styles from './admin-vocab-lemmas.module.css';

type LemmaRow = { id: string; originalWord: string; lemma: string; posTag: string; notes: string; createdAt: string };
type Draft = { originalWord: string; lemma: string; posTag: string; notes: string };
type BannerState = { kind: 'success' | 'error'; text: string };

const PAGE_LIMIT = 100;
const EMPTY_DRAFT: Draft = { originalWord: '', lemma: '', posTag: '', notes: '' };
const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');
const formatDate = (value: string) => {
  const date = new Date(value);
  return !value || Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('vi-VN');
};

function mergeRows(current: LemmaRow[], incoming: LemmaRow[]) {
  const merged = new Map(current.map((row) => [row.id, row]));
  incoming.forEach((row) => merged.set(row.id, row));
  return [...merged.values()];
}

export function AdminVocabLemmas() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const initialSearch = params?.get('search') ?? '';
  const [draftSearch, setDraftSearch] = useState(initialSearch);
  const [search, setSearch] = useState(initialSearch);
  const [rows, setRows] = useState<LemmaRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<BannerState | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [deleteRow, setDeleteRow] = useState<LemmaRow | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const accountRef = useRef(profile.id);
  const mutationLock = useRef(false);
  accountRef.current = profile.id;

  const readList = useCallback(async (targetSearch: string, offset = 0, append = false) => {
    const query = lemmaQuery({ search: targetSearch, offset, limit: PAGE_LIMIT });
    if (!query) { setError('Bộ lọc lemma không hợp lệ.'); return false; }
    const requestId = ++sequence.current;
    const account = profile.id;
    if (append) setLoadingMore(true); else setLoading(true);
    setError(null);
    try {
      const payload = normalizeLemmaListPayload(await window.api.get<unknown>(`/admin/vocab/lemmas/overrides?${query}`));
      if (!payload) throw new Error('Backend trả về danh sách lemma không đúng định dạng.');
      if (requestId !== sequence.current || account !== accountRef.current) return false;
      setRows((current) => append ? mergeRows(current, payload.items as LemmaRow[]) : payload.items as LemmaRow[]);
      setTotal(payload.total);
      return true;
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) setError(`Không tải được Lemma Overrides: ${messageOf(caught)}`);
      return false;
    } finally {
      if (requestId === sequence.current && account === accountRef.current) {
        setLoading(false); setLoadingMore(false);
      }
    }
  }, [profile.id]);

  useEffect(() => {
    setRows([]); setTotal(0); setNotice(null);
    void readList(search);
    return () => { sequence.current += 1; };
  }, [profile.id, readList, search]);

  const applySearch = () => {
    if (mutationLock.current) return;
    const canonical = draftSearch.trim();
    const url = new URL(window.location.href);
    if (canonical) url.searchParams.set('search', canonical); else url.searchParams.delete('search');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    setSearch(canonical);
  };

  const refreshAfterWrite = async () => {
    setRows([]); setTotal(0);
    return readList(search, 0, false);
  };

  const createOverride = async () => {
    if (mutationLock.current) return;
    const body = {
      original_word: draft.originalWord.trim(),
      lemma: draft.lemma.trim(),
      pos_tag: draft.posTag || null,
      notes: draft.notes.trim() || null,
    };
    if (!body.original_word || !body.lemma) {
      setCreateError('Original word và lemma không được trống.');
      return;
    }
    if (!LEMMA_POS_TAGS.includes(draft.posTag)) {
      setCreateError('POS tag không hợp lệ.');
      return;
    }
    mutationLock.current = true; setBusy(true); setNotice(null); setCreateError(null);
    const account = profile.id;
    let acknowledged = false;
    try {
      const ack = normalizeLemmaCreateAck(await window.api.post<unknown>('/admin/vocab/lemmas/overrides', body));
      if (!ack) throw new Error('Backend không trả xác nhận tạo override hợp lệ.');
      acknowledged = true;
      if (account !== accountRef.current) return;
      setCreateOpen(false); setDraft(EMPTY_DRAFT);
      if (!await refreshAfterWrite()) throw new Error('Create đã ACK nhưng canonical readback thất bại. Hãy tải lại trước khi thao tác tiếp.');
      setNotice({ kind: 'success', text: 'Đã tạo override và tải lại danh sách chuẩn từ backend.' });
    } catch (caught) {
      if (account === accountRef.current) {
        const message = `Không xác nhận được trạng thái override: ${messageOf(caught)}`;
        if (acknowledged) setNotice({ kind: 'error', text: message }); else setCreateError(message);
      }
    } finally {
      mutationLock.current = false;
      if (account === accountRef.current) setBusy(false);
    }
  };

  const removeOverride = async () => {
    const row = deleteRow;
    if (!row || !isUuid(row.id) || mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setNotice(null); setDeleteError(null);
    const account = profile.id;
    let acknowledged = false;
    try {
      await window.api.delete(`/admin/vocab/lemmas/overrides/${encodeURIComponent(row.id)}`);
      acknowledged = true;
      if (account !== accountRef.current) return;
      setDeleteRow(null);
      if (!await refreshAfterWrite()) throw new Error('Delete đã trả về nhưng canonical readback thất bại. Hãy tải lại trước khi thao tác tiếp.');
      setNotice({ kind: 'success', text: 'Đã xóa override và tải lại danh sách chuẩn từ backend.' });
    } catch (caught) {
      if (account === accountRef.current) {
        const message = `Không xác nhận được trạng thái xóa: ${messageOf(caught)}`;
        if (acknowledged) setNotice({ kind: 'error', text: message }); else setDeleteError(message);
      }
    } finally {
      mutationLock.current = false;
      if (account === accountRef.current) setBusy(false);
    }
  };

  return (
    <AdminV2Page className="avv-shell avv-console-shell">
      <AdminV2Header
        backHref="/admin/vocab"
        backLabel="← Không gian từ vựng"
        eyebrow="Chuẩn hoá ngôn ngữ"
        title="Lemma Overrides"
        subtitle="Quản lý mapping thủ công cho idiom, proper noun và các trường hợp lemmatizer nhận sai."
        actions={
          <div className={styles.countBox}>
            <span>Đang hiển thị</span>
            <strong>{error ? '—' : `${rows.length}/${total}`}</strong>
          </div>
        }
      />

      <AdminV2StatusBanner banner={notice} />
      {error ? (
        <Notice
          kind="error"
          action={<Button variant="secondary" size="sm" disabled={busy || loading} onClick={() => void readList(search)}>Thử lại</Button>}
        >
          {error}
        </Notice>
      ) : null}

      <AdminV2Section>
        <form className={styles.searchBar} onSubmit={(event) => { event.preventDefault(); applySearch(); }}>
          <label className={styles.searchField}>
            <span className={styles.srOnly}>Tìm original word</span>
            <input
              className={styles.searchInput}
              aria-label="Tìm original word"
              disabled={busy}
              value={draftSearch}
              onChange={(event) => setDraftSearch(event.target.value)}
              placeholder="Tìm theo từ gốc (khớp tiền tố)…"
            />
          </label>
          <Button variant="secondary" size="sm" type="submit" disabled={busy}>Tìm</Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => { setDraft(EMPTY_DRAFT); setNotice(null); setCreateError(null); setCreateOpen(true); }}
          >
            + Thêm override
          </Button>
        </form>

        {loading ? (
          <PageState kind="loading" title="Đang tải danh sách lemma…" />
        ) : rows.length === 0 ? (
          error ? null : <PageState kind="empty" title="Chưa có ánh xạ phù hợp." />
        ) : (
          <div className={cx(adminV2Styles.tableWrap, styles.tableWrap)}>
            <table className={cx('avv-lemma-table', adminV2Styles.table)}>
              <thead>
                <tr>
                  <th>Từ gốc</th>
                  <th><span className={styles.srOnly}>Ánh xạ</span></th>
                  <th>Lemma</th>
                  <th>Từ loại</th>
                  <th>Ghi chú</th>
                  <th>Ngày tạo</th>
                  <th><span className={styles.srOnly}>Thao tác</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td data-label="Từ gốc"><strong className={styles.monoCopy}>{row.originalWord}</strong></td>
                    <td className={styles.mapArrow} aria-hidden="true">→</td>
                    <td data-label="Lemma"><strong className={styles.monoCopy}>{row.lemma}</strong></td>
                    <td data-label="Từ loại">{row.posTag || '—'}</td>
                    <td data-label="Ghi chú">{row.notes || '—'}</td>
                    <td data-label="Ngày tạo">{formatDate(row.createdAt)}</td>
                    <td>
                      <div className={styles.rowActions}>
                        <Button variant="danger" size="sm" disabled={busy} onClick={() => { setDeleteError(null); setDeleteRow(row); }}>Xóa</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!loading && rows.length < total ? (
          <Button
            className={styles.loadMore}
            variant="secondary"
            size="sm"
            disabled={loadingMore}
            onClick={() => void readList(search, rows.length, true)}
          >
            {loadingMore ? 'Đang tải…' : 'Tải thêm'}
          </Button>
        ) : null}
      </AdminV2Section>

      <AdminV2Dialog
        open={createOpen}
        size="md"
        eyebrow="Ánh xạ thủ công"
        title="Thêm lemma override"
        busy={busy}
        onClose={() => { if (!busy) { setCreateOpen(false); setCreateError(null); } }}
        actions={
          <>
            <Button variant="secondary" size="md" disabled={busy} onClick={() => { setCreateOpen(false); setCreateError(null); }}>Hủy</Button>
            <Button variant="primary" size="md" disabled={busy} onClick={() => void createOverride()}>{busy ? 'Đang xác minh…' : 'Lưu override'}</Button>
          </>
        }
      >
        <div className={styles.dialogForm}>
          <label className={styles.dialogField}>
            Original word
            <input autoFocus value={draft.originalWord} maxLength={200} onChange={(event) => setDraft((current) => ({ ...current, originalWord: event.target.value }))} placeholder="VD: phở" />
          </label>
          <label className={styles.dialogField}>
            Lemma (canonical form)
            <input value={draft.lemma} maxLength={200} onChange={(event) => setDraft((current) => ({ ...current, lemma: event.target.value }))} placeholder="VD: phở" />
          </label>
          <label className={styles.dialogField}>
            POS (tuỳ chọn)
            <select value={draft.posTag} onChange={(event) => setDraft((current) => ({ ...current, posTag: event.target.value }))}>
              <option value="">Để lemmatizer phân loại</option>
              {LEMMA_POS_TAGS.filter(Boolean).map((tag) => <option key={tag} value={tag}>{tag}</option>)}
            </select>
          </label>
          <label className={styles.dialogField}>
            Notes (tuỳ chọn)
            <textarea rows={3} value={draft.notes} onChange={(event) => setDraft((current) => ({ ...current, notes: event.target.value }))} placeholder="Lý do override…" />
          </label>
          {createError ? <Notice kind="error">{createError}</Notice> : null}
        </div>
      </AdminV2Dialog>

      <AdminV2Dialog
        open={deleteRow !== null}
        size="sm"
        tone="warning"
        eyebrow="Xác nhận thay đổi"
        title="Xóa override?"
        busy={busy}
        onClose={() => { if (!busy) { setDeleteRow(null); setDeleteError(null); } }}
        actions={
          <>
            <Button variant="secondary" size="md" disabled={busy} onClick={() => { setDeleteRow(null); setDeleteError(null); }}>Hủy</Button>
            <Button variant="danger" size="md" disabled={busy} onClick={() => void removeOverride()}>{busy ? 'Đang xác minh…' : 'Xóa override'}</Button>
          </>
        }
      >
        {deleteRow ? (
          <>
            <p className={styles.dialogText}>Lemmatizer sẽ quay lại cơ chế mặc định cho từ này sau khi backend reload mapping.</p>
            <strong className={styles.monoCopy}>{deleteRow.originalWord} → {deleteRow.lemma}</strong>
            {deleteError ? <Notice kind="error" className={styles.dialogError}>{deleteError}</Notice> : null}
          </>
        ) : null}
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
