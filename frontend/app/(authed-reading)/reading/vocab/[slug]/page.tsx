import type { Metadata } from 'next';
import { Suspense } from 'react';

import { ReadingVocabDetailSwitch } from '@/components/learner/reading-practice/reading-vocab-detail-switch';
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
      <ReadingVocabDetailSwitch slug={slug}>
        {/* @ts-ignore custom element supplied by the coexistence chrome */}
        <aver-chrome active="reading" />
        <ReadingDetail library="vocab" slug={slug} />
      </ReadingVocabDetailSwitch>
    </>
  );
}

export default function ReadingVocabDetailPage({ params }: { params: Promise<{ slug: string }> }) {
  return <Suspense fallback={<main className="rv-shell"><div className="rv-empty" role="status">Đang mở bài đọc…</div></main>}><ReadingVocabDetailRoute params={params} /></Suspense>;
}
