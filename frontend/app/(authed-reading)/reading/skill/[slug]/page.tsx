import type { Metadata } from 'next';
import { Suspense } from 'react';

import { ReadingDetailSwitch } from '@/components/learner/reading-practice/reading-detail-switch';
import { ReadingDetail } from '../../reading-detail';
import { ReadingDetailAssets } from '../../reading-detail-assets';

export const metadata: Metadata = {
  title: 'Bài luyện kỹ năng — Aver Learning',
  robots: { index: false, follow: false },
};

async function ReadingSkillDetailRoute({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <>
      <ReadingDetailAssets />
      <ReadingDetailSwitch library="skill" slug={slug}>
        {/* @ts-ignore custom element supplied by the coexistence chrome */}
        <aver-chrome active="reading" />
        <ReadingDetail library="skill" slug={slug} />
      </ReadingDetailSwitch>
    </>
  );
}

export default function ReadingSkillDetailPage({ params }: { params: Promise<{ slug: string }> }) {
  return <Suspense fallback={<main className="rv-shell"><div className="rv-empty" role="status">Đang mở bài luyện…</div></main>}><ReadingSkillDetailRoute params={params} /></Suspense>;
}
