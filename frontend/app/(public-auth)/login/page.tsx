import type { Metadata } from 'next';
import { Suspense } from 'react';

import { ContactChannels } from '@/components/ui/contact-channels';
import { PublicFooter } from '@/components/ui/shell/public-footer';
import { PUBLIC_HREF } from '@/components/ui/shell/public-links';
import { SiteOperatorFooterSlot } from '@/components/ui/shell/site-operator-footer-slot';
import { ThemeMenu } from '@/components/ui/theme-menu';
import { coursesHref } from '@/lib/public-commerce.mjs';
import { emptySiteInfo } from '@/lib/site-info-model.mjs';

import { LoginBehavior } from './login-behavior';
import styles from './login-v2.module.css';
import { SiteContactChannels } from './site-contact-channels';

export const instant = false;

export const metadata: Metadata = {
  title: 'Đăng nhập — Aver Learning',
  description: 'Đăng nhập Aver Learning bằng Google và nhập mã kích hoạt tài khoản.',
  robots: { index: false, follow: false },
};

function GoogleIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

export default function LoginPage() {
  const coursesLink = coursesHref();
  return (
    <div className={styles.shell}>
      <header className={styles.topbar}>
        <div className={styles.topbarInner}>
          <a href={PUBLIC_HREF.home} className={styles.brand}>
            <span className={styles.brandMark} aria-hidden="true">A</span>
            Aver Learning
          </a>
          <nav className={styles.navGroup} aria-label="Điều hướng công khai">
            <a href={PUBLIC_HREF.library} className={styles.navLink}>Thư viện</a>
            {coursesLink && (
              <a href={coursesLink} className={`${styles.navLink} ${styles.coursesDesktopOnly}`}>
                Khoá học
              </a>
            )}
            <ThemeMenu className={styles.themeWideOnly} />
          </nav>
        </div>
      </header>

      <main className={styles.main} id="main-content" tabIndex={-1}>
        <div className={styles.card}>
          <h1 className={styles.heading}>Đăng nhập</h1>
          <p className={styles.subheading}>
            Thư viện đọc được không cần tài khoản. Lần đầu đăng nhập là có tài khoản luôn. Không cần mật khẩu.
          </p>
          <LoginBehavior
            googleIcon={<GoogleIcon />}
            contactSlot={(
              <Suspense fallback={<ContactChannels contact={emptySiteInfo().contact} />}>
                <SiteContactChannels />
              </Suspense>
            )}
          />
        </div>
      </main>

      <PublicFooter
        operatorSlot={(
          <Suspense fallback={null}>
            <SiteOperatorFooterSlot />
          </Suspense>
        )}
      />
    </div>
  );
}
