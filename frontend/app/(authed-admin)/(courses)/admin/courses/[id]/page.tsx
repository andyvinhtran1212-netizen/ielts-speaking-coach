import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';

import { AdminCourseEdit } from './admin-course-edit';

export const metadata: Metadata = {
  title: 'Sửa khoá · Admin',
  robots: { index: false, follow: false },
};

export default async function AdminCourseEditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <aver-admin-chrome active="courses">
      <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status"><p className="adm-access-state__message">Đang mở khoá…</p></div>}>
        <AdminAccessGate>
          <AdminCourseEdit productId={id} />
        </AdminAccessGate>
      </Suspense>
    </aver-admin-chrome>
  );
}
