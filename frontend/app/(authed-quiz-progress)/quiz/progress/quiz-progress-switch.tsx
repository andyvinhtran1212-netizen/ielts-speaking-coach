'use client';

import type { ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const QuizProgressV2 = lazyPage(() => import('./quiz-progress-v2').then((m) => m.QuizProgressV2));

/** `/quiz/progress`: the old page unless learner_v2 is on. */
export function QuizProgressSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở tiến độ luyện tập" renderV2={() => <QuizProgressV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
