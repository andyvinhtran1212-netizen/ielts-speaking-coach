'use client';

import type { ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const TestsHubV2 = lazyPage(() => import('./tests-hub-v2').then((m) => m.TestsHubV2));

/** `/tests` (LEARNERCORE-0063 FR-086): the old page unless learner_v2 is on. */
export function TestsTreeSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở Thi thử" renderV2={() => <TestsHubV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
