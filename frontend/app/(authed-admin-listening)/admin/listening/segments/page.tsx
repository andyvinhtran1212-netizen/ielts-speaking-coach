import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import HydratedSignal from '@/components/hydrated-signal';
import LegacyModule from '@/components/legacy-module';
import { redirectNoticeHref, searchParamText } from '@/lib/redirect-notice-model.mjs';

import { AdminListeningSegments } from './admin-listening-segments';
import styles from './admin-listening-segments.module.css';

export const metadata: Metadata = {
  title: 'Phân câu Dictation · Admin Listening',
  robots: { index: false, follow: false },
};

async function SegmentsRoute({ searchParams }: { searchParams: Promise<{ content_id?: string | string[]; exercise_id?: string | string[] }> }) {
  const query = await searchParams;
  const contentId = searchParamText(query.content_id);
  if (!contentId) redirect(redirectNoticeHref('/admin/listening'));
  return <>
    <HydratedSignal />
    <LegacyModule src="/js/components/audio-player.js" />
    <aver-admin-chrome active="listening" subsection="segments"><AdminAccessGate><AdminListeningSegments contentId={contentId} requestedExerciseId={searchParamText(query.exercise_id) || null} /></AdminAccessGate></aver-admin-chrome>
  </>;
}

export default function AdminListeningSegmentsPage({ searchParams }: { searchParams: Promise<{ content_id?: string | string[]; exercise_id?: string | string[] }> }) {
  return <Suspense fallback={<AdminV2Page className="alse-shell"><div className={styles.state} role="status">Đang mở trình phân câu…</div></AdminV2Page>}><SegmentsRoute searchParams={searchParams} /></Suspense>;
}
