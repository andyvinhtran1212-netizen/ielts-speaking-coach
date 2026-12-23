import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import { AdminListeningAttempts } from './admin-listening-attempts';
import styles from './admin-listening-attempts.module.css';

export const metadata: Metadata = {
  title: 'Lượt làm bài Listening · Admin',
  description: 'Đối chiếu lượt làm bài Listening và kết quả từng câu trên dữ liệu canonical.',
  robots: { index: false, follow: false },
};

export default function AdminListeningAttemptsPage() {
  return <aver-admin-chrome active="listening" subsection="attempts">
    <AdminAccessGate>
      <Suspense fallback={<AdminV2Page className="ala-shell"><div className={styles.state} role="status">Đang mở lịch sử Listening…</div></AdminV2Page>}>
        <AdminListeningAttempts />
      </Suspense>
    </AdminAccessGate>
  </aver-admin-chrome>;
}
