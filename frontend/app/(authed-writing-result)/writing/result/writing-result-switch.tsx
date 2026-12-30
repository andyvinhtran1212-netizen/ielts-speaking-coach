'use client';

import type { ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const WritingResultPageV2 = lazyPage(() => import('./writing-result-page-v2').then((m) => m.WritingResultPageV2));

/** `/writing/result`: the old page unless learner_v2 is on. */
export function WritingResultSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở phiếu kết quả Writing" renderV2={(accountId) => <WritingResultPageV2 accountId={accountId} />}>
      {children}
    </LearnerPageSwitch>
  );
}
