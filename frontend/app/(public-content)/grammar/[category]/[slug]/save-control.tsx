'use client';

/**
 * "Lưu bài" of a Grammar article (LIBRARY-0061 T014 PR (a); tờ GrammarWikiBai,
 * dòng dưới tiêu đề). Signed-in reader: a pressed toggle that keeps the existing
 * `POST|DELETE /api/grammar/articles/{slug}/save`. Guest: one line with a
 * sign-in link, no pop-up (FR-003). A failed request puts the button back.
 *
 * `GET` on the same path says whether the article is saved. Nothing is shown until
 * the session and that answer are known (the row keeps the button's height, so the
 * text below does not move). When the answer fails or takes over 3 seconds the
 * button says "Lưu bài": saving a saved article again does no harm. A late answer
 * still counts until the reader has pressed the button.
 */
import { useEffect, useRef, useState } from 'react';

import { whenGlobalReady } from '../../../../../lib/when-global-ready.mjs';

import styles from './article.module.css';

type SaveState = 'unknown' | 'guest' | 'reader';

const STATE_WAIT_MS = 3000;
const savePath = (slug: string) => `/api/grammar/articles/${encodeURIComponent(slug)}/save`;

/** One control per article: moving to another article starts over and drops what was on its way. */
export function SaveControl({ slug }: { slug: string }) {
  return <ArticleSave key={slug} slug={slug} />;
}

function ArticleSave({ slug }: { slug: string }) {
  const [who, setWho] = useState<SaveState>('unknown');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pressed = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (next: SaveState) => { if (live) setWho(next); };
    (async () => {
      if (!await whenGlobalReady(
        () => !!(window as any).getSupabase && !!(window as any).api?.getWith && !!(window as any).api?.post && !!(window as any).api?.delete,
        'window.api (nút Lưu bài)',
        { signal: controller.signal },
      )) return;
      try {
        const session = await (window as any).getSupabase?.()?.auth.getSession();
        if (!session?.data?.session) { show('guest'); return; }
      } catch {
        show('guest');
        return;
      }
      if (!live) return;
      timer = setTimeout(() => show('reader'), STATE_WAIT_MS);
      try {
        // A public page reading on its own: a session that ran out must not send the reader to /login.
        const state = await (window as any).api.getWith(savePath(slug), undefined, { signal: controller.signal, noRedirect: true });
        if (live && !pressed.current) setSaved(state?.saved === true);
        show('reader');
      } catch (caught: any) {
        if (!pressed.current) show(caught?.status === 401 ? 'guest' : 'reader');
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      live = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [slug]);

  if (who === 'unknown') return null;

  if (who === 'guest') {
    const next = typeof window === 'undefined' ? '/grammar' : window.location.pathname + window.location.search;
    return (
      <p className={styles.saveNote}>
        <a href={`/login?next=${encodeURIComponent(next)}`}>Đăng nhập</a> để lưu bài.
      </p>
    );
  }

  const toggle = async () => {
    if (busy) return;
    pressed.current = true;
    const wasSaved = saved;
    setBusy(true);
    setFailed(false);
    setSaved(!wasSaved);
    const path = savePath(slug);
    try {
      if (wasSaved) await (window as any).api.delete(path);
      else await (window as any).api.post(path, {});
    } catch {
      setSaved(wasSaved);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <p className={styles.saveNote}>
      <button
        type="button"
        id="save-article-btn"
        aria-pressed={saved}
        aria-busy={busy || undefined}
        className={saved ? `${styles.saveButton} ${styles.saveOn}` : styles.saveButton}
        onClick={toggle}
      >
        {saved ? 'Đã lưu' : 'Lưu bài'}
      </button>
      {failed ? <span role="status" className={styles.muted}> Chưa lưu được, thử lại.</span> : null}
    </p>
  );
}
