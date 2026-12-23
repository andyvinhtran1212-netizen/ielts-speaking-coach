import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page } from '@/components/admin/v2';
import { AdminGrammarArticles } from './admin-grammar-articles';
import styles from './admin-grammar-articles.module.css';

export const metadata: Metadata = {
  title: 'Trình duyệt bài viết Grammar · Admin',
  description: 'Tra cứu nội dung canonical và tín hiệu sử dụng của Grammar Wiki.',
  robots: { index: false, follow: false },
};

export default function AdminGrammarArticlesPage() {
  return <aver-admin-chrome active="grammar" subsection="articles">
    <AdminAccessGate>
      <Suspense fallback={<AdminV2Page className="gaa-shell"><div className={styles.state} role="status">Đang chuẩn bị thư viện nội dung…</div></AdminV2Page>}>
        <AdminGrammarArticles />
      </Suspense>
    </AdminAccessGate>
  </aver-admin-chrome>;
}
