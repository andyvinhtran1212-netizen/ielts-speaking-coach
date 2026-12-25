import type { Metadata } from 'next';

import { ListeningDrillSwitch } from '@/components/learner/listening-drill/listening-drill-switch';

import { ListeningStandaloneDictation } from './listening-standalone-dictation';

export const metadata: Metadata = {
  title: 'Chép chính tả — Aver Learning',
  robots: { index: false, follow: false },
};

export default function ListeningStandaloneDictationPage() {
  return (
    <ListeningDrillSwitch page="dictation">
      <aver-chrome active="listening" />
      <ListeningStandaloneDictation />
    </ListeningDrillSwitch>
  );
}
