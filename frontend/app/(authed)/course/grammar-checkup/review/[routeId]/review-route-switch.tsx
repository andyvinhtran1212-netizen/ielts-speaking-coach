'use client';

import type { ReactNode } from 'react';

import { lazyPage } from '@/components/learner/lazy-page';
import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';

const ReviewRouteV2 = lazyPage(() => import('./review-route-v2').then((m) => m.ReviewRouteV2));

/** A review route only reads the saved report: the old page unless learner_v2 is on. */
export function ReviewRouteSwitch({ children }: { children: ReactNode }) {
  return (
    <LearnerPageSwitch waitingTitle="Đang mở tuyến ôn" renderV2={() => <ReviewRouteV2 />}>
      {children}
    </LearnerPageSwitch>
  );
}
