import type { Metadata } from 'next';
import { Suspense } from 'react';

import { ReadingDetailSwitch } from '@/components/learner/reading-practice/reading-detail-switch';
import { ReadingDetail } from '../../reading-detail';
import { ReadingDetailAssets } from '../../reading-detail-assets';

export const metadata: Metadata = {
  title: 'Bài đọc — Aver Learning',
  robots: { index: false, follow: false },
};

async function ReadingVocabDetailRoute({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <>
      <ReadingDetailAssets />
      <ReadingDetailSwitch library="vocab" slug={slug}>
        {/* @ts-ignore custom element supplied by the coexistence chrome */}
        <aver-chrome active="reading" />
        <ReadingDetail library="vocab" slug={slug} />
      </ReadingDetailSwitch>
    </>
  );
}

export default function ReadingVocabDetailPage({ params }: { params: Promise<{ slug: string }> }) {
  return <Suspense fallback={<main className="rv-shell"><div className="rv-empty" role="status">Đang mở bài đọc…</div></main>}><ReadingVocabDetailRoute params={params} /></Suspense>;
}
