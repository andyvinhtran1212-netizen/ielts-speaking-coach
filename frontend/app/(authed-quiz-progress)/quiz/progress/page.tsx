// Trang "Thống kê luyện tập" trên Next — `/quiz/progress`.
//
// Behavior đã được port sang React trong `quiz-progress-behavior.tsx`; route
// không còn inject `/js/quiz-progress.js`, nên có thể vào bằng App Router soft
// navigation mà không phụ thuộc DOMContentLoaded hay watchdog legacy.
import type { Metadata } from 'next';
import { Suspense } from 'react';

import {
  QuizProgressBehavior,
  QuizProgressLoading,
} from './quiz-progress-behavior';
import { QuizProgressSwitch } from './quiz-progress-switch';
import { quizProgressChromeTab } from '@/lib/quiz-progress-copy.mjs';

export const metadata: Metadata = {
  title: 'Thống kê luyện tập',
  robots: { index: false, follow: false },
};

async function QuizProgressBody({ searchParams }: {
  searchParams?: Promise<{ skill_area?: string | string[] }>;
}) {
  const query = searchParams ? await searchParams : {};
  const rawSkill = Array.isArray(query.skill_area)
    ? (query.skill_area[0] ?? '')
    : (query.skill_area ?? '');
  return (
    <QuizProgressSwitch>
      {/* @ts-ignore — Aver chrome là Web Component dùng chung với legacy. */}
      <aver-chrome active={quizProgressChromeTab(rawSkill)} />
      <QuizProgressBehavior />
    </QuizProgressSwitch>
  );
}

export default function QuizProgressPage({ searchParams }: {
  searchParams?: Promise<{ skill_area?: string | string[] }>;
}) {
  return (
    <Suspense fallback={<><aver-chrome /><QuizProgressLoading /></>}>
      <QuizProgressBody searchParams={searchParams} />
    </Suspense>
  );
}
