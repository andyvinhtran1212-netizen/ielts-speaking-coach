import type { Metadata } from 'next';

import { PracticeListSwitch } from '@/components/learner/practice-list/practice-list-switch';

import { ReadingMiniTestBehavior } from './reading-mini-test-behavior';

export const metadata: Metadata = {
  // Byte-faithful với <title> của bản legacy
  title: 'Mini Tests — Aver Learning',
  robots: { index: false, follow: false },
};

export default function ReadingMiniTestPage() {
  return (
    <PracticeListSwitch page="reading-mini-test">
      {/* @ts-ignore */}
      <aver-chrome active="reading" />
      <ReadingMiniTestBehavior />
    </PracticeListSwitch>
  );
}
