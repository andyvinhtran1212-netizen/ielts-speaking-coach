import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';

import { AdminEnrollments } from '../admin-enrollments';

export const metadata: Metadata = {
  title: 'Đơn đăng ký · Admin',
  robots: { index: false, follow: false },
};

export default async function AdminEnrollmentOrderPage({
  params,
}: {
  params: Promise<{ orderCode: string }>;
}) {
  const { orderCode } = await params;
  let code = orderCode;
  try {
    code = decodeURIComponent(orderCode);
  } catch {
    // Keep raw path segment if malformed percent-encoding.
  }
  return (
    <aver-admin-chrome active="enrollments">
      <Suspense
        fallback={
          <div className="adm-access-state adm-access-state--loading" role="status">
            <p className="adm-access-state__message">Đang mở đơn đăng ký…</p>
          </div>
        }
      >
        <AdminAccessGate>
          <AdminEnrollments initialOrderCode={code} />
        </AdminAccessGate>
      </Suspense>
    </aver-admin-chrome>
  );
}
