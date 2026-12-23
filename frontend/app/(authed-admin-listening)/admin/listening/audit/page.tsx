import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import HydratedSignal from '@/components/hydrated-signal';

import { AdminListeningAudit } from './admin-listening-audit';
import styles from './admin-listening-audit.module.css';

export const metadata: Metadata = {
  title: 'Audit chất lượng · Admin Listening',
  description: 'Đối chiếu live structural health và full-audit đã lưu cho toàn bộ test Listening.',
  robots: { index: false, follow: false },
};

export default function AdminListeningAuditPage() {
  return <>
    <HydratedSignal />
    <aver-admin-chrome active="listening" subsection="audit">
      <AdminAccessGate>
        <Suspense fallback={<AdminV2Page className="alqa-shell"><div className={styles.state} role="status">Đang mở quality audit…</div></AdminV2Page>}>
          <AdminListeningAudit />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  </>;
}
