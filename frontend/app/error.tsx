'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { buildErrorReportHref } from '@/lib/contact-model.mjs';
import { captureException } from '@/lib/sentry-client.mjs';

import { useSessionHomeHref } from './error-home-href';
import { ErrorReference, referenceCode } from './error-reference';
import styles from './error-screen.module.css';

export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const homeHref = useSessionHomeHref();
  const [errorPath, setErrorPath] = useState<string | null>(null);
  useEffect(() => {
    setErrorPath(window.location.pathname);
  }, []);
  useEffect(() => {
    void captureException(error, { tags: { boundary: 'route' }, extra: { digest: error.digest, request_id: (error as { request_id?: unknown }).request_id } });
    const reporter = (window as any).aver?.reportError;
    if (typeof reporter === 'function') reporter(error, { surface: 'next-route-boundary' });
    else console.error('[aver] route boundary', error);
  }, [error]);

  const code = referenceCode(error);
  const reportHref = buildErrorReportHref(homeHref === '/home' ? '/help' : '/contact', code, errorPath);
  return <main className={styles.page}>
    <section className={styles.card} aria-labelledby="route-error-title">
      <p className={styles.eyebrow}>Aver Learning · Khôi phục an toàn</p>
      <h1 className={styles.title} id="route-error-title">Trang này vừa gặp sự cố</h1>
      <p className={styles.copy}>Dữ liệu đã lưu trước đó không bị thay đổi. Bạn có thể thử tải lại phần này; nếu lỗi còn lặp lại, hãy sao chép mã tham chiếu và gửi qua mục Báo lỗi này.</p>
      {code ? <ErrorReference code={code} /> : null}
      <div className={styles.actions}>
        <button className={styles.primary} type="button" onClick={reset}>Thử lại</button>
        <Link className={styles.secondary} href={homeHref}>Về trang chủ</Link>
        <Link className={styles.secondary} href={reportHref}>Báo lỗi này</Link>
      </div>
    </section>
  </main>;
}
