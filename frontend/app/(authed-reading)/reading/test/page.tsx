// Trang Đề đầy đủ trên Next — `/reading/test`.
import type { Metadata } from 'next';

import { PracticeListSwitch } from '@/components/learner/practice-list/practice-list-switch';

import { ReadingTestBehavior } from './reading-test-behavior';

export const metadata: Metadata = {
  title: 'Đề đầy đủ — Aver Learning',
  robots: { index: false, follow: false },
};

export default function ReadingTestPage() {
  return (
    <PracticeListSwitch page="reading-tests">
      {/* Chrome chung. Layout chỉ NẠP script; phần tử phải do từng trang dựng. */}
      {/* @ts-ignore */}
      <aver-chrome active="reading" />
      <ReadingTestBehavior />
    </PracticeListSwitch>
  );
}
