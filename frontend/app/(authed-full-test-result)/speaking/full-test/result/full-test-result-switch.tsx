'use client';

import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const FullTestResultPageV2 = dynamic(() => import('./full-test-result-page-v2').then((m) => m.FullTestResultPageV2), { ssr: false });

/** `/speaking/full-test/result`: the old page unless learner_v2 is on. */
export function FullTestResultSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở kết quả Speaking" renderV2={() => <FullTestResultPageV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
