'use client';

import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

const GrammarLessonV2 = dynamic(() => import('./grammar-lesson-v2').then((m) => m.GrammarLessonV2), {
  ssr: false,
  loading: () => <LearnerTreePending />,
});

/** `/course/grammar-lesson`: one tree for the whole visit, chosen before the lesson opens. */
export function GrammarLessonSwitch({ children }: { children: ReactNode }) {
  return <LatchedLearnerTree v2={<GrammarLessonV2 />} classic={children} />;
}
