'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { isChunkLoadError } from '@/lib/chunk-load-error';
import { buildErrorReportHref } from '@/lib/contact-model.mjs';
import { captureException } from '@/lib/sentry-client.mjs';

import { useSessionHomeHref } from './error-home-href';
import { ErrorReference, referenceCode } from './error-reference';
import styles from './error-screen.module.css';

const CHUNK_ERROR_TITLE = 'Chưa tải được trang này';
const CHUNK_ERROR_COPY = 'Mạng bị ngắt, hoặc trang vừa được cập nhật. Kiểm tra mạng rồi tải lại trang. Phần đã lưu vẫn còn; phần chưa lưu có thể phải làm lại.';
const CHUNK_OFFLINE_NOTICE = 'Máy đang mất mạng. Có mạng lại rồi bấm Tải lại trang.';

export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const homeHref = useSessionHomeHref();
  const [errorPath, setErrorPath] = useState<string | null>(null);
  const [offlineWarned, setOfflineWarned] = useState(false);
  const chunkError = isChunkLoadError(error);
  useEffect(() => {
    setErrorPath(window.location.pathname);
  }, []);
  useEffect(() => {
    setOfflineWarned(false);
  }, [error]);
  useEffect(() => {
    if (!offlineWarned) return undefined;
    const clearNotice = () => setOfflineWarned(false);
    window.addEventListener('online', clearNotice);
    return () => window.removeEventListener('online', clearNotice);
  }, [offlineWarned]);
  useEffect(() => {
    void captureException(error, { tags: { boundary: 'route' }, extra: { digest: error.digest, request_id: (error as { request_id?: unknown }).request_id } });
    const reporter = (window as any).aver?.reportError;
    if (typeof reporter === 'function') reporter(error, { surface: 'next-route-boundary' });
    else console.error('[aver] route boundary', error);
  }, [error]);

  const handlePrimaryAction = () => {
    if (!chunkError) {
      reset();
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false && !offlineWarned) {
      setOfflineWarned(true);
      return;
    }
    window.location.reload();
  };

  const code = referenceCode(error);
  const reportHref = buildErrorReportHref(homeHref === '/home' ? '/help' : '/contact', code, errorPath);
  return <><link rel="stylesheet" href="/css/aver-design/tokens.css" /><main className={styles.page}>
    <section className={styles.card} aria-labelledby="route-error-title">
      <p className={styles.eyebrow}>Aver Learning · Khôi phục an toàn</p>
      <h1 className={styles.title} id="route-error-title">{chunkError ? CHUNK_ERROR_TITLE : 'Trang này vừa gặp sự cố'}</h1>
      <p className={styles.copy}>{chunkError ? CHUNK_ERROR_COPY : 'Dữ liệu đã lưu trước đó không bị thay đổi. Bạn có thể thử tải lại phần này; nếu lỗi còn lặp lại, hãy sao chép mã tham chiếu và gửi qua mục Báo lỗi này.'}</p>
      {code ? <ErrorReference code={code} /> : null}
      {chunkError && offlineWarned ? <p className={styles.reference} role="status">{CHUNK_OFFLINE_NOTICE}</p> : null}
      <div className={styles.actions}>
        <button className={styles.primary} type="button" onClick={handlePrimaryAction}>{chunkError ? 'Tải lại trang' : 'Thử lại'}</button>
        <Link className={styles.secondary} href={homeHref}>Về trang chủ</Link>
        <Link className={styles.secondary} href={reportHref}>Báo lỗi này</Link>
      </div>
    </section>
  </main></>;
}
