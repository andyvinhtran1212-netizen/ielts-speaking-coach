'use client';

import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const WritingResultPageV2 = dynamic(() => import('./writing-result-page-v2').then((m) => m.WritingResultPageV2), { ssr: false });

/** `/writing/result`: the old page unless learner_v2 is on. */
export function WritingResultSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở phiếu kết quả Writing" renderV2={(accountId) => <WritingResultPageV2 accountId={accountId} />}>
      {children}
    </LearnerPageSwitch>
  );
}
