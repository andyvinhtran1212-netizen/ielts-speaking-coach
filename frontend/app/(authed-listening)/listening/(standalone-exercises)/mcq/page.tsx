import type { Metadata } from 'next';

import { ListeningDrillSwitch } from '@/components/learner/listening-drill/listening-drill-switch';

import { ListeningStandaloneWorkspace } from '../_components/listening-standalone-workspace';

export const metadata: Metadata = {
  title: 'Trắc nghiệm — Aver Learning',
  robots: { index: false, follow: false },
};

export default function ListeningMcqPage() {
  return (
    <ListeningDrillSwitch page="mcq">
      <aver-chrome active="listening" />
      <ListeningStandaloneWorkspace mode="mcq" />
    </ListeningDrillSwitch>
  );
}
