import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page, PageState } from '@/components/admin/v2';

import { AdminVocabContent } from './admin-vocab-content';

export const metadata: Metadata = { title: 'Kho từ vựng · Admin', robots: { index: false, follow: false } };

export default function AdminVocabContentPage() {
  return (
    <aver-admin-chrome active="vocab" subsection="content">
      <AdminAccessGate>
        <Suspense
          fallback={
            <AdminV2Page className="avv-shell">
              <PageState kind="loading" title="Đang mở Content workspace…" />
            </AdminV2Page>
          }
        >
          <AdminVocabContent />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
