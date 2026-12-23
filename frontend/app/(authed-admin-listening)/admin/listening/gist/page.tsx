import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import HydratedSignal from '@/components/hydrated-signal';
import LegacyModule from '@/components/legacy-module';
import { redirectNoticeHref, searchParamText } from '@/lib/redirect-notice-model.mjs';

import { AdminListeningGist } from './admin-listening-gist';
import styles from './admin-listening-gist.module.css';

export const metadata: Metadata = {
  title: 'Biên tập Gist · Admin Listening',
  robots: { index: false, follow: false },
};

async function GistRoute({ searchParams }: { searchParams: Promise<{ content_id?: string | string[]; exercise_id?: string | string[] }> }) {
  const query = await searchParams;
  const contentId = searchParamText(query.content_id);
  if (!contentId) redirect(redirectNoticeHref('/admin/listening'));
  return <>
    <HydratedSignal />
    <LegacyModule src="/js/components/audio-player.js" />
    <aver-admin-chrome active="listening" subsection="gist"><AdminAccessGate><AdminListeningGist contentId={contentId} requestedExerciseId={searchParamText(query.exercise_id) || null} /></AdminAccessGate></aver-admin-chrome>
  </>;
}

export default function AdminListeningGistPage({ searchParams }: { searchParams: Promise<{ content_id?: string | string[]; exercise_id?: string | string[] }> }) {
  return <Suspense fallback={<AdminV2Page className="alge-shell"><div className={styles.state} role="status">Đang mở trình biên tập Gist…</div></AdminV2Page>}><GistRoute searchParams={searchParams} /></Suspense>;
}
