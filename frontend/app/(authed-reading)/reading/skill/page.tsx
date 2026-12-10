// Trang Luyện theo dạng trên Next — `/reading/skill`.
import { Suspense } from 'react';
import type { Metadata } from 'next';

import { SkillProgramSwitch } from '@/components/learner/skill-program/skill-program-switch';
import { ReadingSkillBehavior } from './reading-skill-behavior';

export const metadata: Metadata = {
  title: 'Luyện theo dạng — Aver Learning',
  robots: { index: false, follow: false },
};

export default function ReadingSkillPage() {
  return (
    <SkillProgramSwitch kind="reading-skill">
      {/* Chrome chung. Layout chỉ NẠP script; phần tử phải do từng trang dựng. */}
      {/* @ts-ignore */}
      <aver-chrome active="reading" />
      <Suspense fallback={<p role="status">Đang tải thư viện…</p>}><ReadingSkillBehavior /></Suspense>
    </SkillProgramSwitch>
  );
}
