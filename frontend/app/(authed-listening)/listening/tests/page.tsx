// CSS RIÊNG của trang nhả ở ĐÂY chứ không ở layout: bốn trang trong nhóm định
// nghĩa lại cùng những selector, nạp chung thì tệp cuối thắng. Nó đứng SAU
// `listening.css` của layout — đúng thứ tự bản legacy.
import type { Metadata } from 'next';

import { PracticeListSwitch } from '@/components/learner/practice-list/practice-list-switch';
import { ListeningTestsBehavior } from './listening-tests-behavior';

export const metadata: Metadata = {
  // D-122 / LIS-TITLE-CODE-1: title tiếng Việt nhất quán, không giữ "Cambridge" trên danh sách luyện đề chung
  title: 'Đề Listening đầy đủ — Aver Learning',
  robots: { index: false, follow: false },
};

export default function ListeningTestsPage() {
  return (
    <PracticeListSwitch page="listening-tests">
      <link rel="stylesheet" href="/css/listening-tests.css" />
      {/* @ts-ignore */}
      <aver-chrome active="listening" />
      <ListeningTestsBehavior />
    </PracticeListSwitch>
  );
}
