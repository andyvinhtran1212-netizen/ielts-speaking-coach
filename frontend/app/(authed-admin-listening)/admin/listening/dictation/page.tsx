import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import { AdminListeningDictation } from './admin-listening-dictation';
import styles from './admin-listening-dictation.module.css';

export const metadata: Metadata = {
  title: 'Báo cáo chép chính tả · Admin',
  description: 'Đối chiếu phiên chép chính tả, từng câu và xu hướng lỗi trên dữ liệu canonical.',
  robots: { index: false, follow: false },
};

export default function AdminListeningDictationPage() {
  return <aver-admin-chrome active="listening" subsection="dictation-reports">
    <AdminAccessGate>
      <Suspense fallback={<AdminV2Page className="aldict-shell"><div className={styles.state} role="status">Đang mở báo cáo chép chính tả…</div></AdminV2Page>}>
        <AdminListeningDictation />
      </Suspense>
    </AdminAccessGate>
  </aver-admin-chrome>;
}
