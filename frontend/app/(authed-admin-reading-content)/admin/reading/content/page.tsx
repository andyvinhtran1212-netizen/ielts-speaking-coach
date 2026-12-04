import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { redirectUnderAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { AdminReadingContent } from './admin-reading-content';

export const metadata: Metadata = {
  title: 'Nội dung Reading · Admin',
  description: 'Import, kiểm định và vận hành thư viện Reading.',
  robots: { index: false, follow: false },
};

export default async function AdminReadingContentPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  redirectUnderAdminFrameV2('/admin/reading/content', {
    library: typeof params.library === 'string' ? params.library : undefined,
    page: typeof params.page === 'string' ? params.page : undefined,
  });
  return <aver-admin-chrome active="reading" subsection="content"><AdminAccessGate><Suspense fallback={<div role="status">Đang khôi phục lựa chọn…</div>}><AdminReadingContent /></Suspense></AdminAccessGate></aver-admin-chrome>;
}
