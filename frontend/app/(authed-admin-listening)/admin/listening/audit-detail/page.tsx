import type { Metadata } from 'next';
import { Suspense } from 'react';
import { redirect } from 'next/navigation';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import HydratedSignal from '@/components/hydrated-signal';
import LegacyModule from '@/components/legacy-module';
import { redirectNoticeHref, searchParamText } from '@/lib/redirect-notice-model.mjs';

import { AdminListeningAuditDetail } from './admin-listening-audit-detail';
import styles from './admin-listening-audit-detail.module.css';

export const metadata: Metadata = {
  title: 'Audit workspace · Admin Listening',
  description: 'Đối chiếu, sửa và triage một Listening test bằng dữ liệu canonical.',
  robots: { index: false, follow: false },
};

async function AuditDetailRoute({ searchParams }: { searchParams: Promise<{ id?: string | string[] }> }) {
  const id = searchParamText((await searchParams).id);
  if (!id) redirect(redirectNoticeHref('/admin/listening/audit'));
  return <aver-admin-chrome active="listening" subsection="audit">
    <AdminAccessGate><AdminListeningAuditDetail testId={id} /></AdminAccessGate>
  </aver-admin-chrome>;
}

export default function AdminListeningAuditDetailPage({ searchParams }: { searchParams: Promise<{ id?: string | string[] }> }) {
  return <>
    <HydratedSignal />
    <LegacyModule src="/js/components/audio-player.js" />
    <Suspense fallback={<AdminV2Page className="alqad-shell"><div className={styles.state} role="status">Đang mở audit workspace…</div></AdminV2Page>}>
      <AuditDetailRoute searchParams={searchParams} />
    </Suspense>
  </>;
}
