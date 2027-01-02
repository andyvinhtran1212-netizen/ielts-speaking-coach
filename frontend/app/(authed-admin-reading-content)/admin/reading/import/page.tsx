import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { requireAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { AdminReadingContent } from '../content/admin-reading-content';

export const metadata: Metadata = {
  title: 'Nhập nội dung Reading · Admin',
  description: 'Trang nhập thủ công thư viện Reading (ẩn khỏi sidebar).',
  robots: { index: false, follow: false },
};

export default function AdminReadingImportPage() {
  requireAdminFrameV2();
  return (
    <aver-admin-chrome active="reading" subsection="content">
      <AdminAccessGate>
        <Suspense fallback={<div role="status">Đang khôi phục lựa chọn…</div>}>
          <AdminReadingContent basePath="/admin/reading/import" />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
