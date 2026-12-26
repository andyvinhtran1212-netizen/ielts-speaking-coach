'use client';

import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const MockResultPageV2 = dynamic(() => import('./mock-result-page-v2').then((m) => m.MockResultPageV2), { ssr: false });

/** `/tests/mock/result`: the old page unless learner_v2 is on. */
export function MockResultSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở kết quả thi thử" renderV2={() => <MockResultPageV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
