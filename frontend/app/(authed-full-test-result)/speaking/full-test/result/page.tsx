import type { Metadata } from 'next';
import { Suspense } from 'react';

import {
  FullTestResultBehavior,
  FullTestResultLoading,
} from './full-test-result-behavior';
import { FullTestResultSwitch } from './full-test-result-switch';

export const metadata: Metadata = {
  title: 'Kết quả Speaking · Aver Learning',
  robots: { index: false, follow: false },
};

export default function FullTestResultPage() {
  return (
    <FullTestResultSwitch>
      {/* @ts-ignore — Aver chrome là Web Component dùng chung với legacy. */}
      <aver-chrome active="speaking" />
      <Suspense fallback={<FullTestResultLoading />}>
        <FullTestResultBehavior />
      </Suspense>
    </FullTestResultSwitch>
  );
}
