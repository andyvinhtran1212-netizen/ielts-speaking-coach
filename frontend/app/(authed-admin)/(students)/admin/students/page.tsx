import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { redirectUnderAdminFrameV2 } from '@/lib/admin-frame-redirect';

import { AdminStudentsDirectory } from './admin-students-directory';

export const metadata: Metadata = {
  title: 'Học viên · Lớp & Học viên · Admin',
  robots: { index: false, follow: false },
};

export default async function AdminStudentsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const initialQuery = typeof params.q === 'string' ? params.q : undefined;
  redirectUnderAdminFrameV2('/admin/students', { q: initialQuery });
  return (
    <aver-admin-chrome active="classes" subsection="students">
      <AdminAccessGate>
        <AdminStudentsDirectory initialQuery={initialQuery} />
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
