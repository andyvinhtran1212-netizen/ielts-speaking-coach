import type { Metadata } from 'next';

import { ListeningDrillSwitch } from '@/components/learner/listening-drill/listening-drill-switch';

import { ListeningStandaloneWorkspace } from '../_components/listening-standalone-workspace';

export const metadata: Metadata = {
  title: 'Đúng / Sai — Aver Learning',
  robots: { index: false, follow: false },
};

export default function ListeningTrueFalsePage() {
  return (
    <ListeningDrillSwitch page="tf">
      <aver-chrome active="listening" />
      <ListeningStandaloneWorkspace mode="true_false" />
    </ListeningDrillSwitch>
  );
}
