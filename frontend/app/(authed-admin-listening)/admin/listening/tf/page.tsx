import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import HydratedSignal from '@/components/hydrated-signal';
import LegacyModule from '@/components/legacy-module';
import { redirectNoticeHref, searchParamText } from '@/lib/redirect-notice-model.mjs';

import { AdminListeningTrueFalse } from './admin-listening-true-false';
import styles from './admin-listening-true-false.module.css';

export const metadata: Metadata = {
  title: 'Biên tập True / False / Not Given · Admin Listening',
  robots: { index: false, follow: false },
};

async function TrueFalseRoute({ searchParams }: { searchParams: Promise<{ content_id?: string | string[]; exercise_id?: string | string[] }> }) {
  const query = await searchParams;
  const contentId = searchParamText(query.content_id);
  if (!contentId) redirect(redirectNoticeHref('/admin/listening'));
  return (
    <>
      <HydratedSignal />
      <LegacyModule src="/js/components/audio-player.js" />
      <aver-admin-chrome active="listening" subsection="tf">
        <AdminAccessGate>
          <AdminListeningTrueFalse contentId={contentId} requestedExerciseId={searchParamText(query.exercise_id) || null} />
        </AdminAccessGate>
      </aver-admin-chrome>
    </>
  );
}

export default function AdminListeningTrueFalsePage({ searchParams }: { searchParams: Promise<{ content_id?: string | string[]; exercise_id?: string | string[] }> }) {
  return (
    <Suspense fallback={<AdminV2Page className="altf-shell"><div className={styles.state} role="status">Đang mở trình biên tập True / False / Not Given…</div></AdminV2Page>}>
      <TrueFalseRoute searchParams={searchParams} />
    </Suspense>
  );
}
