import type { Metadata } from 'next';
import { Suspense } from 'react';
import { SkillProgramSwitch } from '@/components/learner/skill-program/skill-program-switch';
import { ListeningSourceCollection } from './source-collection';

export const metadata: Metadata = { title: '80 ngày Listening — Aver Learning', robots: { index: false, follow: false } };

export default function SourceCollectionPage() {
  return (
    <SkillProgramSwitch kind="80-days">
      <link rel="stylesheet" href="/css/listening-source-collection.css" />
      <aver-chrome active="listening" />
      <Suspense fallback={<main className="source-shell" role="status">Đang mở bộ luyện…</main>}>
        <ListeningSourceCollection />
      </Suspense>
    </SkillProgramSwitch>
  );
}
