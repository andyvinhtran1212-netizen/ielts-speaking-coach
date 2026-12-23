import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';

import styles from './admin-reading-attempts.module.css';
import { AdminReadingAttempts } from './admin-reading-attempts';

export const metadata: Metadata = {
  title: 'Reading · Lượt làm bài · Admin',
  robots: { index: false, follow: false },
};

export default function AdminReadingAttemptsPage() {
  return (
    <aver-admin-chrome active="overview" subsection="reading-attempts">
      <AdminAccessGate>
        <Suspense fallback={<AdminV2Page as="main" className={`${styles.shell} ara-shell`}><div className={styles.state} role="status">Đang chuẩn bị bộ lọc dữ liệu…</div></AdminV2Page>}>
          <AdminReadingAttempts />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
