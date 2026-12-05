import type { Metadata } from 'next';
import { Suspense } from 'react';

import { InstructorCompare } from './instructor-compare';

export const metadata: Metadata = {
  title: 'So sánh và ghép phiên bản · Aver Learning',
  robots: { index: false, follow: false },
};

export default function InstructorComparePage() {
  const frameV2 = process.env.ADMIN_FRAME_V2 === '1';
  return (
    <Suspense fallback={<div className="ic-main"><div className="ic-state" role="status"><span className="ic-spinner" />Đang mở workspace so sánh…</div></div>}>
      <InstructorCompare frameV2={frameV2} />
    </Suspense>
  );
}
