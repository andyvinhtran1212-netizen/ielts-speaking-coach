import type { Metadata } from 'next';
import { Suspense } from 'react';

import {
  FullTestResultBehavior,
  FullTestResultLoading,
} from './full-test-result-behavior';

export const metadata: Metadata = {
  title: 'Kết quả Full Test · Aver Learning',
  robots: { index: false, follow: false },
};

export default function FullTestResultPage() {
  return (
    <>
      {/* @ts-ignore — Aver chrome là Web Component dùng chung với legacy. */}
      <aver-chrome active="speaking" />
      <Suspense fallback={<FullTestResultLoading />}>
        <FullTestResultBehavior />
      </Suspense>
    </>
  );
}
