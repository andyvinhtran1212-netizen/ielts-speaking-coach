import type { Metadata } from 'next';
import { Suspense } from 'react';

import { InstructorDashboard } from './instructor-dashboard';

export const metadata: Metadata = {
  title: 'Trang giảng viên · Aver Learning',
  robots: { index: false, follow: false },
};

export default function InstructorPage() {
  const frameV2 = process.env.ADMIN_FRAME_V2 === '1';
  return (
    <Suspense fallback={<div className="ins-state" role="status">Đang tải workspace…</div>}>
      <InstructorDashboard frameV2={frameV2} />
    </Suspense>
  );
}
