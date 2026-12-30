'use client';

import type { ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const FullTestResultPageV2 = lazyPage(() => import('./full-test-result-page-v2').then((m) => m.FullTestResultPageV2));

/** `/speaking/full-test/result`: the old page unless learner_v2 is on. */
export function FullTestResultSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở kết quả Speaking" renderV2={() => <FullTestResultPageV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
