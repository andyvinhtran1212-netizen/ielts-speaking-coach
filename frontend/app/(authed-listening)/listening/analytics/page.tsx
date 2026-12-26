// Trang Thống kê Listening trên Next — `/listening/analytics`.
//
// THỨ TỰ CASCADE ở đây là bản sao chính xác của trang legacy:
//   tokens → components (khung) → listening.css (layout) → tailwind → CSS trang
// Tailwind phải đứng TRƯỚC CSS của trang. Bốn shelf trong cùng nhóm thì ngược
// lại — chúng KHÔNG nạp tailwind — nên hai thứ này là việc của TỪNG TRANG chứ
// không đặt được ở layout dùng chung.
import type { Metadata } from 'next';

import { PracticeListSwitch } from '@/components/learner/practice-list/practice-list-switch';
import { ListeningAnalyticsBehavior } from './listening-analytics-behavior';
import { ListeningAnalyticsShell } from './page-shell';

export const metadata: Metadata = {
  // Byte-faithful với <title> của bản legacy
  title: 'Thống kê Listening — Aver Learning',
  robots: { index: false, follow: false },
};

export default function ListeningAnalyticsPage() {
  return (
    <PracticeListSwitch page="listening-analytics">
      <link rel="stylesheet" href="/css/tailwind.build.css" />
      <link rel="stylesheet" href="/css/listening-analytics.css" />
      {/* Chrome chung. Layout chỉ NẠP script; phần tử phải do từng trang dựng. */}
      {/* @ts-ignore */}
      <aver-chrome active="listening" />
      <ListeningAnalyticsShell>
        <ListeningAnalyticsBehavior />
      </ListeningAnalyticsShell>
    </PracticeListSwitch>
  );
}
