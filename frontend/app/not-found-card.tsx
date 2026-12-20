'use client';

import Link from 'next/link';

import { useSessionHomeHref } from './error-home-href';
import styles from './error-screen.module.css';

// The 404 card shared by the root not-found and the Grammar not-found (which
// embeds inside LibraryFrame's `<main id="main-content">` and passes `embedded`
// to avoid nested `<main>` landmarks). Neither links tokens.css directly so
// each route loads `/css/aver-design/tokens.css` at most once.
export default function NotFoundCard({ embedded = false }: { embedded?: boolean } = {}) {
  const homeHref = useSessionHomeHref();
  const Tag = embedded ? 'div' : 'main';
  return <Tag className={styles.page}>
    <section className={styles.card} aria-labelledby="not-found-title">
      <p className={styles.eyebrow}>404 · Không tìm thấy</p>
      <h1 className={styles.title} id="not-found-title">Trang này không còn ở đây</h1>
      <p className={styles.copy}>Đường dẫn có thể đã thay đổi hoặc nội dung chưa được xuất bản. Hãy quay lại trang chủ để tiếp tục học.</p>
      <div className={styles.actions}>
        <Link className={styles.primary} href={homeHref}>Về trang chủ</Link>
        <Link className={styles.secondary} href="/grammar">Mở Grammar Wiki</Link>
        {/* D-353: same destination as error.tsx, without a reference code (a 404 has no error to report). */}
        <Link className={styles.secondary} href={homeHref === '/home' ? '/help' : '/contact'}>Liên hệ</Link>
      </div>
    </section>
  </Tag>;
}
