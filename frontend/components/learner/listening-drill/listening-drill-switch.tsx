'use client';

// /listening/dictation, /gist, /tf and /mcq: old page or v2 page. The learner
// types, answers and listens here, so the choice is latched before either tree
// mounts.
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

import type { ListeningDrillPage } from './listening-drill-v2';

const View = dynamic(
  () => import('./listening-drill-v2').then((m) => m.ListeningDrillV2),
  { ssr: false, loading: () => <LearnerTreePending /> },
);

export function ListeningDrillSwitch({ page, children }: { page: ListeningDrillPage; children: ReactNode }) {
  return <LatchedLearnerTree v2={<View page={page} />} classic={children} />;
}
