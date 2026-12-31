import type { Metadata } from 'next';

import { TeacherResourcesPage } from './teacher-resources-page';

export const metadata: Metadata = {
  title: 'Kho học liệu cho giáo viên — Aver Learning',
  robots: { index: false, follow: false },
};

export default function Page() {
  return <TeacherResourcesPage />;
}
