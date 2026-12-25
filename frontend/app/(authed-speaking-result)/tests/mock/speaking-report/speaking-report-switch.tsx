'use client';

import type { ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const SpeakingReportPageV2 = lazyPage(() => import('./speaking-report-page-v2').then((m) => m.SpeakingReportPageV2));

/** `/tests/mock/speaking-report`: the old page unless learner_v2 is on. */
export function SpeakingReportSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở nhận xét Speaking" renderV2={() => <SpeakingReportPageV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
