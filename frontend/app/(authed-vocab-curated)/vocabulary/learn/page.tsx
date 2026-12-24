import type { Metadata } from 'next';
import Link from 'next/link';

import { PracticeListSwitch } from '@/components/learner/practice-list/practice-list-switch';

import { VocabCuratedHome } from './vocab-curated-home';

export const metadata: Metadata = {
  title: 'Học từ có chủ đích — Lộ trình từ vựng',
  robots: { index: false, follow: false },
};

export default function VocabCuratedPage() {
  return (
    <PracticeListSwitch page="vocabulary-learn">
      {/* @ts-ignore custom element được đăng ký bởi AuthedShell. */}
      <aver-chrome active="vocabulary" />
      <main className="vc-shell">
        <header className="vc-topbar">
          <Link href="/vocabulary/hub">← Kho từ vựng</Link>
          <Link href="/vocabulary">Từ điển từ vựng</Link>
        </header>
        <section className="vc-hero" aria-labelledby="vc-title">
          <p className="vc-eyebrow">Học từ có chủ đích</p>
          <h1 id="vc-title">Học ít hơn. <span>Dùng được nhiều hơn.</span></h1>
          <p>Mỗi bài học giải quyết một nghĩa, một cấu trúc và một tình huống nói cụ thể — đặc biệt nhắm vào lỗi hay gặp của học viên Việt Nam.</p>
        </section>
        <VocabCuratedHome />
      </main>
    </PracticeListSwitch>
  );
}
