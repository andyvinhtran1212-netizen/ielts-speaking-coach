import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { redirectUnderAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { AdminListeningTests } from './admin-listening-tests';

export const metadata: Metadata = {
  title: 'Listening tests · Admin',
  description: 'Kiểm định Cambridge bundles, audio và phạm vi hiển thị của kho Listening.',
  robots: { index: false, follow: false },
};

export default async function AdminListeningTestsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  redirectUnderAdminFrameV2('/admin/listening/tests', {
    status: typeof params.status === 'string' ? params.status : undefined,
    test_type: typeof params.type === 'string' ? params.type : undefined,
    search: typeof params.search === 'string' ? params.search : undefined,
    page: typeof params.page === 'string' ? params.page : undefined,
  });
  return <aver-admin-chrome active="listening" subsection="tests"><AdminAccessGate><Suspense fallback={<main className="alt-shell"><div className="alt-state" role="status">Đang mở kho test…</div></main>}><AdminListeningTests /></Suspense></AdminAccessGate></aver-admin-chrome>;
}
