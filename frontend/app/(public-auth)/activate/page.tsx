import type { Metadata } from 'next';
import { Suspense } from 'react';

import { ContactChannels } from '@/components/ui/contact-channels';
import { PublicFooter } from '@/components/ui/shell/public-footer';
import { PUBLIC_HREF } from '@/components/ui/shell/public-links';
import { SiteOperatorFooterSlot } from '@/components/ui/shell/site-operator-footer-slot';
import { ThemeMenu } from '@/components/ui/theme-menu';
import { coursesHref } from '@/lib/public-commerce.mjs';
import { emptySiteInfo } from '@/lib/site-info-model.mjs';

import styles from '../login/login-v2.module.css';
import { SiteContactChannels } from '../login/site-contact-channels';
import { ActivateBehavior } from './activate-behavior';

export const instant = false;

export const metadata: Metadata = {
  title: 'Nhập mã kích hoạt — Aver Learning',
  description: 'Kiểm tra và xác nhận mã kích hoạt khoá học hoặc lớp trên Aver Learning.',
  robots: { index: false, follow: false },
};

// Strip `#code=` synchronously before analytics-beacon.js or error-reporter.js
// can observe the address bar. The raw value lives only in a document global
// until ActivateBehavior consumes and deletes it on mount.
const STRIP_HASH_CODE_SCRIPT = `(function(){try{var h=window.location.hash||'';if(!h)return;var p=new URLSearchParams(h.charAt(0)==='#'?h.slice(1):h);if(!p.has('code'))return;var c=p.get('code')||'';if(c.trim())window.__averPendingActivateHashCode=c.trim();p.delete('code');var r=p.toString();window.history.replaceState(null,'',window.location.pathname+window.location.search+(r?'#'+r:''));}catch(_){}})();`;

export default function ActivatePage() {
  const coursesLink = coursesHref();
  return (
    <div className={styles.shell}>
      <script dangerouslySetInnerHTML={{ __html: STRIP_HASH_CODE_SCRIPT }} />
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
            <ThemeMenu />
          </nav>
        </div>
      </header>

      <main className={styles.main} id="main-content" tabIndex={-1}>
        <div className={styles.card}>
          <h1 className={styles.heading}>Nhập mã kích hoạt</h1>
          <p className={styles.subheading}>
            Kiểm tra quyền đi kèm mã trước khi xác nhận mở khoá.
          </p>
          <ActivateBehavior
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
