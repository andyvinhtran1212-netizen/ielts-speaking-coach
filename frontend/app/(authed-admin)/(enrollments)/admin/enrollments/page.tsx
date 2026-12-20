import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';

import { AdminEnrollments } from './admin-enrollments';

export const metadata: Metadata = {
  title: 'Đơn đăng ký · Admin',
  robots: { index: false, follow: false },
};

export default function AdminEnrollmentsPage() {
  return (
    <aver-admin-chrome active="enrollments">
      <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status"><p className="adm-access-state__message">Đang mở danh sách đơn đăng ký…</p></div>}>
        <AdminAccessGate>
          <AdminEnrollments />
        </AdminAccessGate>
      </Suspense>
    </aver-admin-chrome>
  );
}
