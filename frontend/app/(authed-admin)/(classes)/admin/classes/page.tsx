import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';

import { AdminClassesDirectory } from './admin-classes-directory';

export const metadata: Metadata = {
  title: 'Lớp & Học viên · Admin',
  robots: { index: false, follow: false },
};

export default function AdminClassesPage() {
  return (
    <aver-admin-chrome active="classes" subsection="classes">
      <AdminAccessGate>
        <Suspense fallback={null}>
          <AdminClassesDirectory />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
