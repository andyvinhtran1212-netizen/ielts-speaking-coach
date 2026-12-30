'use client';

import type { ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const SessionResultPageV2 = lazyPage(() => import('./session-result-page-v2').then((m) => m.SessionResultPageV2));

/** `/result`: the old page unless learner_v2 is on. */
export function SessionResultSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở kết quả luyện tập" renderV2={() => <SessionResultPageV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
