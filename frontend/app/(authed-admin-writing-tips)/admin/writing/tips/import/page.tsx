import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { requireAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { AdminWritingTips } from '../admin-writing-tips';

export const metadata: Metadata = {
  title: 'Nhập mẹo Writing · Admin',
  description: 'Trang nhập thủ công mẹo Writing (ẩn khỏi sidebar).',
  robots: { index: false, follow: false },
};

export default function AdminWritingTipsImportPage() {
  requireAdminFrameV2();
  return (
    <aver-admin-chrome active="writing" subsection="tips">
      <AdminAccessGate>
        <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status"><p className="adm-access-state__message">Đang mở thư viện mẹo Writing…</p></div>}>
          <AdminWritingTips basePath="/admin/writing/tips/import" />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
