'use client';

// /teacher-resources (TEACHERKIT-0111): published lesson packages for accounts
// with view access. The server checks access on every read and every file; this
// page only words the answer. A file opens through a short-lived signed link that the
// server logs before handing it out.
import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { formatFileSize } from '@/components/ui/file-upload';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson, postBrowserJsonAt } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { FILE_LABEL, SKILL_LABEL, SOURCE_LABEL, bandText, errorOf } from '@/lib/teacher-resources';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './teacher-resources.module.css';

type Kit = ApiGetJson<'/api/teacher-resources'>['items'][number];
type KitFile = Kit['files'][number];
type State =
  | { kind: 'loading' }
  | { kind: 'closed' }
  | { kind: 'denied'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; items: Kit[] };

const OPEN = '/api/teacher-resources/{resource_id}/files/{kind}/open';

/** Remounted per account, so one account's packages never show for another. */
export function TeacherResourcesPage() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Dành cho giáo viên</p>
        <h1 className={styles.title}>Kho học liệu</h1>
        <p className={styles.lead}>Mỗi gói đủ cho một buổi dạy: slide, phiếu cho học viên và tờ hướng dẫn cho giáo viên.</p>
      </header>
      {accountId ? <Library key={accountId} /> : <PageState kind="loading" title="Đang tải kho học liệu…" />}
    </div>
  );
}

function Library() {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [skill, setSkill] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    setState({ kind: 'loading' });
    (async () => {
      let next: State;
      try {
        if (!await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (teacher-resources)')) throw null;
        const list = await getBrowserJson('/api/teacher-resources', undefined, abort.signal);
        if (!list) return; // 401: the transport is already sending the visitor to sign in
        next = { kind: 'ready', items: list.items };
      } catch (caught) {
        const { status, message } = errorOf(caught);
        next = status === 404 ? { kind: 'closed' } : status === 403 ? { kind: 'denied', message } : { kind: 'error', message };
      }
      if (!abort.signal.aborted) setState(next);
    })();
    return () => abort.abort();
  }, [attempt]);

  const onDenied = useCallback((message: string) => setState({ kind: 'denied', message }), []);

  if (state.kind === 'loading') return <PageState kind="loading" title="Đang tải kho học liệu…" />;
  if (state.kind === 'closed') return <PageState kind="empty" title="Kho chưa mở" body="Kho học liệu cho giáo viên chưa được bật. Quay lại sau nhé." />;
  if (state.kind === 'denied') return <PageState kind="locked" label="Chưa có quyền xem" title="Bạn chưa xem được kho này" body={state.message} />;
  if (state.kind === 'error') {
    return <div role="alert"><PageState kind="error" title="Chưa tải được kho học liệu" body={state.message}
      action={<Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>Thử lại</Button>} /></div>;
  }
  if (!state.items.length) return <PageState kind="empty" title="Chưa có gói nào được đăng" body="Gói mới sẽ hiện ở đây khi được đăng." />;

  const skills = Object.keys(SKILL_LABEL).filter((key) => state.items.some((kit) => kit.skill === key));
  const shown = skill ? state.items.filter((kit) => kit.skill === skill) : state.items;
  return (
    <>
      {skills.length > 1 ? (
        <div className={styles.filters} role="group" aria-label="Lọc theo kỹ năng">
          {['', ...skills].map((key) => (
            <button key={key} type="button" aria-pressed={skill === key} onClick={() => setSkill(key)}>
              {key ? SKILL_LABEL[key] : 'Tất cả'}
            </button>
          ))}
        </div>
      ) : null}
      <ul className={styles.list} aria-label="Các gói buổi dạy">
        {shown.map((kit) => <KitCard key={kit.id} kit={kit} onDenied={onDenied} />)}
      </ul>
    </>
  );
}

function KitCard({ kit, onDenied }: { kit: Kit; onDenied: (message: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lock = useRef(false);

  const open = async (file: KitFile, mode: 'view' | 'download') => {
    if (lock.current) return;
    // The tab must open inside the click, before the request, or browsers block it.
    const tab = mode === 'view' ? window.open('', '_blank') : null;
    if (mode === 'view' && !tab) {
      setError('Trình duyệt đang chặn cửa sổ mới. Cho phép trang này mở cửa sổ mới, hoặc bấm Tải về.');
      return;
    }
    if (tab) tab.opener = null;
    lock.current = true;
    setBusy(`${file.kind}:${mode}`);
    setError(null);
    try {
      const link = await postBrowserJsonAt(OPEN, `/api/teacher-resources/${kit.id}/files/${file.kind}/open`, { mode });
      if (!link) { tab?.close(); return; } // 401: already on the way to sign in
      if (tab) tab.location.replace(link.url); else window.location.assign(link.url);
    } catch (caught) {
      tab?.close();
      const { status, message } = errorOf(caught);
      if (status === 403) { onDenied(message); return; }
      setError(message);
    } finally {
      lock.current = false;
      setBusy(null);
    }
  };

  return (
    <li className={styles.kit}>
      <article aria-labelledby={`kit-${kit.id}`}>
        <p className={styles.meta}>{SKILL_LABEL[kit.skill] ?? kit.skill} · Band {bandText(kit.target_band)} · {kit.minutes} phút</p>
        <h2 id={`kit-${kit.id}`} className={styles.kitTitle}>{kit.title}</h2>
        <p className={styles.summary}>{kit.summary}</p>
        {kit.teaching_idea ? (
          <details className={styles.idea}>
            <summary>Ý tưởng dạy</summary>
            <p>{kit.teaching_idea}</p>
          </details>
        ) : null}
        <ul className={styles.files} aria-label={`Tệp của ${kit.title}`}>
          {kit.files.map((file) => {
            const label = FILE_LABEL[file.kind];
            return (
              <li key={file.kind}>
                <span className={styles.fileName}>
                  <strong>{label}</strong>
                  <small>{file.filename} · {formatFileSize(file.size_bytes)}</small>
                </span>
                <span className={styles.actions}>
                  {file.kind !== 'slides_pptx' ? (
                    <Button variant="secondary" size="sm" disabled={busy !== null} aria-label={`Xem ${label}`} onClick={() => void open(file, 'view')}>
                      {busy === `${file.kind}:view` ? 'Đang mở…' : 'Xem'}
                    </Button>
                  ) : null}
                  <Button variant="secondary" size="sm" disabled={busy !== null} aria-label={`Tải về ${label}`} onClick={() => void open(file, 'download')}>
                    {busy === `${file.kind}:download` ? 'Đang lấy…' : 'Tải về'}
                  </Button>
                </span>
              </li>
            );
          })}
        </ul>
        {error ? <Notice kind="error" live="alert">{error}</Notice> : null}
        <p className={styles.source}>Nguồn: {SOURCE_LABEL[kit.source_kind] ?? kit.source_kind}{kit.source_note ? `. ${kit.source_note}` : ''}</p>
      </article>
    </li>
  );
}
