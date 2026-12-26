import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { requireAdminFrameV2 } from '@/lib/admin-frame-redirect';

import { AdminSpeakingGrading } from './admin-speaking-grading';

export const metadata: Metadata = {
  title: 'Chấm Speaking thi thử · Admin',
  robots: { index: false, follow: false },
};

export default function AdminSpeakingGradingPage() {
  // A page of the new frame (G09-T08, item 432): 404 while ADMIN_FRAME_V2 is off.
  requireAdminFrameV2();
  return (
    <aver-admin-chrome active="speaking-grading">
      <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status"><p className="adm-access-state__message">Đang mở hàng chờ Speaking…</p></div>}>
        <AdminAccessGate>
          <AdminSpeakingGrading />
        </AdminAccessGate>
      </Suspense>
    </aver-admin-chrome>
  );
}
