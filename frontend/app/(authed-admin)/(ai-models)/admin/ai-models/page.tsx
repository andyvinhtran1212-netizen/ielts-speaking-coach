import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page } from '@/components/admin/v2';

import styles from './admin-ai-models.module.css';
import { AdminAiPanel } from './admin-ai-panel';

export const metadata: Metadata = {
  title: 'AI và mô hình · Admin',
  robots: { index: false, follow: false },
};

// ADMINIA-0074 FR-074: the model table moved here from /admin.
export default function AdminAiModelsPage() {
  return (
    <aver-admin-chrome active="ai-models">
      <AdminAccessGate>
        <AdminV2Page as="main" className={styles.shell}>
          <AdminV2Header
            eyebrow="Hệ thống"
            title="AI và mô hình"
            subtitle="Model đang dùng cho từng tính năng, lượt gọi và chi phí, lỗi gọi AI. Mỗi lần đổi model cần xác nhận kèm lý do."
          />
          <AdminAiPanel />
        </AdminV2Page>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
