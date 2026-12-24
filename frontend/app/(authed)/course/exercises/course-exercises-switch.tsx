'use client';

import dynamic from 'next/dynamic';
import { useLayoutEffect, useRef, type ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';
import { useAuth } from '@/lib/auth/auth-provider';

import { LiveCourseAccount } from './live-account';

const CourseExercisesV2 = dynamic(() => import('./course-exercises-v2').then((m) => m.CourseExercisesV2), {
  ssr: false,
  loading: () => <LearnerTreePending />,
});

/** `/course/exercises`: one tree for the whole visit, chosen before a session can start. */
export function CourseExercisesSwitch({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const account = status === 'signed-in' ? user?.id || null : null;
  const liveAccount = useRef<string | null>(null);
  // Layout effect: it runs before the passive cleanup of an unmounted page.
  useLayoutEffect(() => { liveAccount.current = account; }, [account]);
  return (
    <LiveCourseAccount.Provider value={liveAccount}>
      <LatchedLearnerTree v2={<CourseExercisesV2 />} classic={children} />
    </LiveCourseAccount.Provider>
  );
}
