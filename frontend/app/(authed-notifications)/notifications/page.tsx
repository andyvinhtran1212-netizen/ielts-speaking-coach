import type { Metadata } from 'next';
import { Suspense } from 'react';

import { NotificationsPage } from './notifications-page';

export const metadata: Metadata = {
  title: 'Thông báo — Aver Learning',
  robots: { index: false, follow: false },
};

export default function Page() {
  return (
    <Suspense fallback={null}>
      <NotificationsPage />
    </Suspense>
  );
}
