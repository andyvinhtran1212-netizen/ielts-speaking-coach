import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';

import { AdminTeacherResources } from './admin-teacher-resources';

export const metadata: Metadata = {
  title: 'Kho học liệu giáo viên · Admin',
  robots: { index: false, follow: false },
};

export default function AdminTeacherResourcesPage() {
  return <aver-admin-chrome active="library"><AdminAccessGate><AdminTeacherResources /></AdminAccessGate></aver-admin-chrome>;
}
