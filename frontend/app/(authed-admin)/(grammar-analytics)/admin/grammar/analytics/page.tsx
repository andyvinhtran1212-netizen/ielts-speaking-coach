import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page, PageState } from '@/components/admin/v2';
import { AdminGrammarAnalytics } from './admin-grammar-analytics';

export const metadata: Metadata = {
  title: 'Thống kê sử dụng Grammar · Admin',
  description: 'Theo dõi tín hiệu sử dụng canonical của Grammar Wiki.',
  robots: { index: false, follow: false },
};

export default function AdminGrammarAnalyticsPage() {
  return <aver-admin-chrome active="grammar" subsection="analytics">
    <AdminAccessGate>
      <Suspense fallback={<AdminV2Page className="gax-shell"><PageState kind="loading" title="Đang chuẩn bị thống kê Grammar…" /></AdminV2Page>}>
        <AdminGrammarAnalytics />
      </Suspense>
    </AdminAccessGate>
  </aver-admin-chrome>;
}
