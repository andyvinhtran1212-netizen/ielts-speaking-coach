'use client';

// Chooses between the legacy route tree (default, flag off, or `?view=all`)
// and the v2 LearnerFrame layout (`learner_v2` on, loaded lazily).
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { useLearnerV2, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
import type { SkillProgramRouteKind } from '@/lib/skill-program-v2-model.mjs';
import { wantsClassicView } from '@/lib/skill-hub-model.mjs';

const SkillProgramV2 = dynamic(
  () => import('./skill-program-v2').then((m) => m.SkillProgramV2),
  { ssr: false },
);

export interface SkillProgramSwitchProps {
  kind: SkillProgramRouteKind;
  day?: number;
  lessonId?: string;
  origin?: 'general' | 'ielts' | 'lessons';
  slug?: string;
  children: ReactNode;
}

export function SkillProgramSwitch({ children, ...rest }: SkillProgramSwitchProps) {
  const { state, accountId } = useLearnerV2();
  const search = useLocationSearch();
  if (state === 'on' && accountId && !wantsClassicView(search)) {
    return <SkillProgramV2 {...rest} />;
  }
  return <>{children}</>;
}
