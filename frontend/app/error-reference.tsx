'use client';

// PUBLICSITE-0059 FR-015 (G05-T15; TrangLoi màn 5): the reference code of a
// system error and its "Sao chép mã" button. The code is an API `X-Request-ID`
// (kept as `request_id` on errors thrown by the api.js transport) or, for a
// render error, `error.digest`; never the error message. The button label turns
// into "Đã sao chép" for 3 seconds, announced through role="status".
import { useEffect, useRef, useState } from 'react';

import styles from './error-screen.module.css';

export const COPIED_VISIBLE_MS = 3000;

/** The code to show: the API request id when the error carries one, else the render digest. */
export function referenceCode(error: { digest?: string } | null | undefined): string | null {
  const id = (error as { request_id?: unknown } | null | undefined)?.request_id;
  const pick = typeof id === 'string' && id.trim() ? id : error?.digest;
  return typeof pick === 'string' && pick.trim() ? pick.trim() : null;
}

export function ErrorReference({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      return; // the code stays visible and selectable; no false "Đã sao chép"
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_VISIBLE_MS);
  };

  return (
    <>
      <p className={styles.reference}>Mã tham chiếu: <code>{code}</code></p>
      <button className={styles.secondary} type="button" onClick={copy}>{copied ? 'Đã sao chép' : 'Sao chép mã'}</button>
      <span role="status" className={styles.srOnly}>{copied ? 'Đã sao chép mã tham chiếu' : ''}</span>
    </>
  );
}
