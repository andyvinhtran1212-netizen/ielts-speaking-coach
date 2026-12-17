import type { Metadata } from 'next';
import { Suspense } from 'react';

import { SkillProgramSwitch } from '@/components/learner/skill-program/skill-program-switch';
import { ListeningLessonDetail } from '../../lessons/[lessonId]/lesson-detail';

export const metadata: Metadata = { title: 'General Listening — Aver Learning', robots: { index: false, follow: false } };

async function GeneralLessonRoute({ params }: { params: Promise<{ lessonId: string }> }) {
  const { lessonId } = await params;
  return (
    <SkillProgramSwitch kind="listening-lesson" lessonId={lessonId} origin="general">
      {/* @ts-ignore */}
      <aver-chrome active="listening" />
      <ListeningLessonDetail lessonId={lessonId} />
    </SkillProgramSwitch>
  );
}

export default function GeneralLessonPage({ params }: { params: Promise<{ lessonId: string }> }) {
  return <Suspense fallback={<main className="lp-shell"><div className="lp-state" role="status">Đang mở bài học…</div></main>}><GeneralLessonRoute params={params} /></Suspense>;
}
