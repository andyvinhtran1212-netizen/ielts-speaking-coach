import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { requireAdminFrameV2 } from '@/lib/admin-frame-redirect';

import { normalizeReleaseSha } from '@/lib/admin-incidents-model.mjs';

import { AdminIncidents } from './admin-incidents';

export const metadata: Metadata = {
  title: 'Hộp thư sự cố · Admin',
  robots: { index: false, follow: false },
};

export default function AdminIncidentsPage() {
  requireAdminFrameV2();
  const webRelease = normalizeReleaseSha(process.env.VERCEL_GIT_COMMIT_SHA);
  return (
    <aver-admin-chrome active="error-logs">
      <AdminAccessGate>
        <Suspense fallback={null}>
          <AdminIncidents webRelease={webRelease} />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
