import { Suspense } from 'react';
import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page, PageState } from '@/components/admin/v2';

import { AdminVocabTopics } from './admin-vocab-topics';

export const metadata: Metadata = { title: 'Chủ đề nội dung · Admin', robots: { index: false, follow: false } };

export default function AdminVocabTopicsPage() {
  return (
    <aver-admin-chrome active="vocab" subsection="topics">
      <AdminAccessGate>
        <Suspense
          fallback={
            <AdminV2Page className="avv-shell">
              <PageState kind="loading" title="Đang mở Topic workspace…" />
            </AdminV2Page>
          }
        >
          <AdminVocabTopics />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
