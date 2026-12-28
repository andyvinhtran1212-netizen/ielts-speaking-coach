'use client';

import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const SessionResultPageV2 = dynamic(() => import('./session-result-page-v2').then((m) => m.SessionResultPageV2), { ssr: false });

/** `/result`: the old page unless learner_v2 is on. */
export function SessionResultSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở kết quả luyện tập" renderV2={() => <SessionResultPageV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
