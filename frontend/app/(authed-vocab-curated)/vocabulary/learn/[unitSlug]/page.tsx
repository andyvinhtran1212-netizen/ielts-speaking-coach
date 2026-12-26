import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';

import { VocabUnitSwitch } from '@/components/learner/vocabulary/vocab-unit-switch';

import { VocabUnitLesson } from './vocab-unit-lesson';

export const metadata: Metadata = {
  title: 'Bài học từ vựng — Lộ trình từ vựng',
  robots: { index: false, follow: false },
};

export default async function VocabUnitPage({ params }: { params: Promise<{ unitSlug: string }> }) {
  const { unitSlug } = await params;
  return (
    <VocabUnitSwitch unitSlug={unitSlug}>
      {/* @ts-ignore custom element được đăng ký bởi AuthedShell. */}
      <aver-chrome active="vocabulary" />
      <main className="vc-shell">
        <header className="vc-topbar"><Link href="/vocabulary/learn">← Lộ trình từ vựng</Link><Link href="/vocabulary">Từ điển từ vựng</Link></header>
        <Suspense fallback={<section className="vc-state" role="status">Đang mở bài học từ vựng…</section>}>
          <VocabUnitLesson unitSlug={unitSlug} />
        </Suspense>
      </main>
    </VocabUnitSwitch>
  );
}
