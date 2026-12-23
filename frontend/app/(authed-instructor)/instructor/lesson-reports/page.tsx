import type { Metadata } from 'next';

import { InstructorLessonReports } from './instructor-lesson-reports';

export const metadata: Metadata = {
  title: 'Kết quả theo buổi · Trang giảng viên · Aver Learning',
  robots: { index: false, follow: false },
};

export default function InstructorLessonReportsPage() {
  return <InstructorLessonReports />;
}
