'use client';

import type { ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const MockResultPageV2 = lazyPage(() => import('./mock-result-page-v2').then((m) => m.MockResultPageV2));

/** `/tests/mock/result`: the old page unless learner_v2 is on. */
export function MockResultSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở kết quả thi thử" renderV2={() => <MockResultPageV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
