import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';

import { AdminCourses } from './admin-courses';

export const metadata: Metadata = {
  title: 'Khoá học · Admin',
  robots: { index: false, follow: false },
};

export default function AdminCoursesPage() {
  return (
    <aver-admin-chrome active="courses">
      <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status"><p className="adm-access-state__message">Đang mở danh sách khoá…</p></div>}>
        <AdminAccessGate>
          <AdminCourses />
        </AdminAccessGate>
      </Suspense>
    </aver-admin-chrome>
  );
}
