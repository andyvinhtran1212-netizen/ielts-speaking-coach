import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import HydratedSignal from '@/components/hydrated-signal';
import LegacyModule from '@/components/legacy-module';
import { redirectNoticeHref, searchParamText } from '@/lib/redirect-notice-model.mjs';

import { AdminListeningMcq } from './admin-listening-mcq';
import styles from './admin-listening-mcq.module.css';

export const metadata: Metadata = {
  title: 'Biên tập Multiple Choice · Admin Listening',
  robots: { index: false, follow: false },
};

async function McqRoute({ searchParams }: { searchParams: Promise<{ content_id?: string | string[]; exercise_id?: string | string[] }> }) {
  const query = await searchParams;
  const contentId = searchParamText(query.content_id);
  if (!contentId) redirect(redirectNoticeHref('/admin/listening'));
  return <>
    <HydratedSignal />
    <LegacyModule src="/js/components/audio-player.js" />
    <aver-admin-chrome active="listening" subsection="mcq">
      <AdminAccessGate>
        <AdminListeningMcq contentId={contentId} requestedExerciseId={searchParamText(query.exercise_id) || null} />
      </AdminAccessGate>
    </aver-admin-chrome>
  </>;
}

export default function AdminListeningMcqPage({ searchParams }: { searchParams: Promise<{ content_id?: string | string[]; exercise_id?: string | string[] }> }) {
  return <Suspense fallback={<AdminV2Page className="almc-shell"><div className={styles.state} role="status">Đang mở trình biên tập Multiple Choice…</div></AdminV2Page>}>
    <McqRoute searchParams={searchParams} />
  </Suspense>;
}
