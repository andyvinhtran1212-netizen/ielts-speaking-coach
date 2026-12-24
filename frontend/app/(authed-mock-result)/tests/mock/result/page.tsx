// Trang "Kết quả thi thử" (phiếu điểm TRF) trên Next — `/tests/mock/result`.
//
// Behavior đã được port sang React trong `mock-result-behavior.tsx`; route
// không còn inject `/js/mock-result.js`, nên soft navigation không phụ thuộc
// DOMContentLoaded, hydration timing hay watchdog legacy.
import type { Metadata } from 'next';
import { Suspense } from 'react';

import { MockResultBehavior, MockResultLoading } from './mock-result-behavior';
import { MockResultSwitch } from './mock-result-switch';

export const metadata: Metadata = {
  title: 'Kết quả thi thử — Aver Learning',
  robots: { index: false, follow: false },
};

export default function MockResultPage() {
  return (
    <MockResultSwitch>
      {/* @ts-ignore — Aver chrome là Web Component dùng chung với legacy. */}
      <aver-chrome active="home" />
      <Suspense fallback={<MockResultLoading />}>
        <MockResultBehavior />
      </Suspense>
    </MockResultSwitch>
  );
}
