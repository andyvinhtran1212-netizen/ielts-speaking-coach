import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { requireAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { SOURCES, normalizeReleaseSha } from '@/lib/admin-incidents-model.mjs';

import { AdminIncidentDetail } from './admin-incident-detail';

export const metadata: Metadata = {
  title: 'Nhóm sự cố · Admin',
  robots: { index: false, follow: false },
};

export default async function AdminIncidentDetailPage(
  { params }: { params: Promise<{ source: string; fingerprint: string }> },
) {
  requireAdminFrameV2();
  const { source, fingerprint } = await params;
  if (!SOURCES.includes(source) || !/^[0-9a-f]{40}$/.test(fingerprint)) notFound();
  const webRelease = normalizeReleaseSha(process.env.VERCEL_GIT_COMMIT_SHA);
  return (
    <aver-admin-chrome active="error-logs">
      <AdminAccessGate>
        <AdminIncidentDetail source={source} fingerprint={fingerprint} webRelease={webRelease} />
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
