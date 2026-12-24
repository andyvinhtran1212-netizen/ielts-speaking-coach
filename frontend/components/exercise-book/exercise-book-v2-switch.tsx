'use client';

// Chooses between the legacy SachBaiTap tree (default, flag off, or `?view=all`)
// and the v2 LearnerFrame shell (`learner_v2` on, loaded lazily). The choice is
// latched before a runner mounts, so a slow profile never unmounts an active
// attempt or its audio; see `latched-learner-tree.tsx`.
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

import type { ExerciseBookV2Props } from './exercise-book-v2';

const PENDING = <LearnerTreePending testId="exercise-book-switch-loading" />;

const ExerciseBookV2 = dynamic(
  () => import('./exercise-book-v2').then((m) => m.ExerciseBookV2),
  { ssr: false, loading: () => PENDING },
);

export type ExerciseBookV2SwitchProps = ExerciseBookV2Props & {
  children: ReactNode;
};

export function ExerciseBookV2Switch({ children, ...rest }: ExerciseBookV2SwitchProps) {
  return <LatchedLearnerTree pending={PENDING} v2={<ExerciseBookV2 {...rest} />} classic={children} />;
}
