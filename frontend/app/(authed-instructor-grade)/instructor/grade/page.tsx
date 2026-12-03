import type { Metadata } from 'next';
import { Suspense } from 'react';

import { InstructorGrade } from './instructor-grade';

export const metadata: Metadata = {
  title: 'Chấm bài Writing · Aver Learning',
  robots: { index: false, follow: false },
};

export default function InstructorGradePage() {
  const frameV2 = process.env.ADMIN_FRAME_V2 === '1';
  return (
    <Suspense fallback={<div className="ig-main"><div className="ig-state" role="status"><span className="ig-spinner" />Đang mở bài chấm…</div></div>}>
      <InstructorGrade frameV2={frameV2} />
    </Suspense>
  );
}
