'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from 'react';

import {
  COMMENT_BANK_CHANGE_EVENT,
  COMMENT_BANK_LOCAL_NOTICE,
  addCommentItem,
  commentBankStorageKey,
  exportCommentBankJson,
  filterComments,
  importCommentBankJson,
  insertCommentAtCursor,
  readCommentBank,
  writeCommentBank,
} from '@/lib/comment-bank-model.mjs';

import styles from './comment-bank.module.css';

export interface CommentBankProps {
  accountId: string | null | undefined;
  scope: string;
  value: string;
  onInsert: (nextValue: string) => void;
  disabled?: boolean;
  maxLength?: number;
  textareaRef?: { readonly current: HTMLTextAreaElement | null };
  label?: string;
  fieldLabel?: string;
}

async function readUploadedFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Không đọc được tệp.'));
    reader.readAsText(file);
  });
}

function getLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function CommentBank({
  accountId,
  scope,
  value,
  onInsert,
  disabled = false,
  maxLength,
  textareaRef,
  label = 'Câu mẫu',
  fieldLabel,
}: CommentBankProps) {
  const storageKey = useMemo(() => commentBankStorageKey(accountId, scope), [accountId, scope]);
  const [open, setOpen] = useState(false);
  const [bankState, setBankState] = useState<{ key: string; items: string[] }>(() => ({
    key: storageKey,
    items: readCommentBank(getLocalStorage(), storageKey),
  }));
  const [query, setQuery] = useState('');
  const [draftTemplate, setDraftTemplate] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const latestStorageKeyRef = useRef(storageKey);
  latestStorageKeyRef.current = storageKey;
  const isMountedRef = useRef(true);
  const panelId = useId();

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const items = useMemo(
    () => (bankState.key === storageKey ? bankState.items : readCommentBank(getLocalStorage(), storageKey)),
    [bankState, storageKey],
  );

  const reloadFromStorage = useCallback(() => {
    setBankState({
      key: storageKey,
      items: readCommentBank(getLocalStorage(), storageKey),
    });
  }, [storageKey]);

  useEffect(() => {
    reloadFromStorage();
    setDraftTemplate('');
    setError('');
    setStatus('');
  }, [reloadFromStorage]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === storageKey) reloadFromStorage();
    };
    const onBankChange = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string }>).detail;
      if (!detail || detail.key === storageKey) reloadFromStorage();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(COMMENT_BANK_CHANGE_EVENT, onBankChange);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(COMMENT_BANK_CHANGE_EVENT, onBankChange);
    };
  }, [reloadFromStorage, storageKey]);

  const persistItems = useCallback((nextItems: string[], targetKey: string = storageKey) => {
    if (!isMountedRef.current || latestStorageKeyRef.current !== targetKey) {
      return false;
    }
    const storage = getLocalStorage();
    const ok = writeCommentBank(storage, targetKey, nextItems);
    if (!ok) {
      return false;
    }
    setBankState({ key: targetKey, items: readCommentBank(storage, targetKey) });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(COMMENT_BANK_CHANGE_EVENT, { detail: { key: targetKey } }));
    }
    return true;
  }, [storageKey]);

  const visibleItems = useMemo(() => filterComments(items, query), [items, query]);

  const handleSaveSample = () => {
    if (disabled) return;
    // Generic templates come exclusively from the bank's own template input,
    // never from the active student grading draft (`value` / `textareaRef`).
    const storage = getLocalStorage();
    const baseItems = storage ? readCommentBank(storage, storageKey) : items;
    const res = addCommentItem(baseItems, draftTemplate);
    if (res.error) {
      setError(res.error);
      setStatus('');
      return;
    }
    setError('');
    if (!res.added) {
      setStatus('Câu mẫu này đã có trong kho.');
      return;
    }
    if (!persistItems(res.items, storageKey)) {
      setError('Không lưu được vào bộ nhớ trình duyệt.');
      setStatus('');
      return;
    }
    setDraftTemplate('');
    setStatus('Đã lưu câu mẫu.');
  };

  const handleInsertItem = (snippet: string) => {
    if (disabled) return;
    const el = textareaRef?.current ?? null;
    const res = insertCommentAtCursor({
      currentValue: value,
      insertText: snippet,
      selectionStart: el?.selectionStart ?? null,
      selectionEnd: el?.selectionEnd ?? null,
      maxLength: typeof maxLength === 'number' ? maxLength : null,
    });
    if (!res.ok) {
      setError(res.error);
      setStatus('');
      return;
    }
    setError('');
    setStatus('');
    onInsert(res.nextValue);
    if (el) {
      const targetCursor = res.nextCursor;
      queueMicrotask(() => {
        try {
          el.focus();
          el.setSelectionRange(targetCursor, targetCursor);
        } catch {
          /* focus/selection optional */
        }
      });
    }
  };

  const handleDeleteItem = (target: string) => {
    if (disabled) return;
    const storage = getLocalStorage();
    const baseItems = storage ? readCommentBank(storage, storageKey) : items;
    const nextItems = baseItems.filter((item) => item !== target);
    if (!persistItems(nextItems, storageKey)) {
      setError('Không xoá được khỏi bộ nhớ trình duyệt.');
      setStatus('');
      return;
    }
    setError('');
    setStatus('Đã xoá câu mẫu.');
  };

  const handleExport = () => {
    if (disabled) return;
    const storage = getLocalStorage();
    const listToExport = storage ? readCommentBank(storage, storageKey) : items;
    const json = exportCommentBankJson(listToExport);
    try {
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `aver-comment-bank-${scope}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      }
      setError('');
      setStatus(`Đã xuất ${listToExport.length} câu mẫu.`);
    } catch {
      setError('Không thể xuất tệp JSON.');
      setStatus('');
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || disabled) return;
    const targetStorageKey = storageKey;
    let rawText = '';
    try {
      rawText = await readUploadedFileText(file);
    } catch {
      if (!isMountedRef.current || latestStorageKeyRef.current !== targetStorageKey) return;
      setError('Không đọc được tệp JSON.');
      setStatus('');
      return;
    }
    if (!isMountedRef.current || latestStorageKeyRef.current !== targetStorageKey) {
      if (isMountedRef.current) {
        setError('Tài khoản hoặc phạm vi đã thay đổi trong lúc đọc tệp. Đã huỷ nhập JSON.');
        setStatus('');
      }
      return;
    }
    const latestItems = readCommentBank(getLocalStorage(), targetStorageKey);
    const res = importCommentBankJson(latestItems, rawText);
    if (!res.ok) {
      setError(res.error);
      setStatus('');
      return;
    }
    setError('');
    if (!persistItems(res.items, targetStorageKey)) {
      setError('Không lưu được câu mẫu đã nhập vào trình duyệt.');
      setStatus('');
      return;
    }
    setStatus(
      res.addedCount > 0
        ? `Đã nhập thêm ${res.addedCount} câu mẫu.`
        : 'Không có câu mẫu mới (các câu trùng đã được bỏ qua).',
    );
  };

  return (
    <div className={styles.root} data-comment-bank-scope={scope}>
      <div className={styles.bar}>
        <button
          type="button"
          className={styles.toggle}
          disabled={disabled}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={fieldLabel ? `${label} ${fieldLabel} (${items.length})` : undefined}
          onClick={() => setOpen((current) => !current)}
        >
          {`💬 ${label} (${items.length})`}
        </button>
      </div>

      {open ? (
        <div id={panelId} className={styles.panel}>
          <p className={styles.notice}>{COMMENT_BANK_LOCAL_NOTICE}</p>

          <div className={styles.templateRow}>
            <input
              type="text"
              className={styles.templateInput}
              aria-label="Nhập câu mẫu chung"
              placeholder="Nhập câu mẫu chung mới…"
              value={draftTemplate}
              disabled={disabled}
              onChange={(event) => setDraftTemplate(event.target.value)}
            />
            <button
              type="button"
              className={styles.actionBtn}
              disabled={disabled}
              onClick={handleSaveSample}
            >
              Thêm câu mẫu
            </button>
          </div>

          <div className={styles.toolbar}>
            <input
              type="search"
              className={styles.searchInput}
              aria-label="Tìm câu mẫu"
              placeholder="Tìm câu mẫu…"
              value={query}
              disabled={disabled}
              onChange={(event) => setQuery(event.target.value)}
            />
            <button
              type="button"
              className={styles.actionBtn}
              disabled={disabled}
              onClick={handleExport}
            >
              Xuất JSON
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
            >
              Nhập JSON
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              aria-label="Chọn tệp JSON câu mẫu"
              className={styles.fileInput}
              disabled={disabled}
              onChange={(event) => { void handleImportFile(event); }}
            />
          </div>

          {error ? <p className={styles.error} role="alert">{error}</p> : null}
          {!error && status ? <p className={styles.status} role="status">{status}</p> : null}

          {visibleItems.length > 0 ? (
            <ul className={styles.list}>
              {visibleItems.map((item) => (
                <li key={item} className={styles.item}>
                  <button
                    type="button"
                    className={styles.insertBtn}
                    disabled={disabled}
                    onClick={() => handleInsertItem(item)}
                  >
                    {item}
                  </button>
                  <button
                    type="button"
                    className={styles.deleteBtn}
                    disabled={disabled}
                    aria-label={`Xoá câu mẫu: ${item}`}
                    onClick={() => handleDeleteItem(item)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.empty}>
              {items.length === 0
                ? 'Chưa có câu mẫu nào. Hãy nhập câu mẫu chung ở ô trên rồi bấm "Thêm câu mẫu".'
                : 'Không tìm thấy câu mẫu phù hợp.'}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
