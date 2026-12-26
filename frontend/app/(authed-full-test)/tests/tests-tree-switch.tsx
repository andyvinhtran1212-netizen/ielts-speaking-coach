'use client';

import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const TestsHubV2 = dynamic(() => import('./tests-hub-v2').then((m) => m.TestsHubV2), { ssr: false });

/** `/tests` (LEARNERCORE-0063 FR-086): the old page unless learner_v2 is on. */
export function TestsTreeSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở Thi thử" renderV2={() => <TestsHubV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
