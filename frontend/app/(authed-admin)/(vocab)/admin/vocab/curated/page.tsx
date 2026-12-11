import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminVocabEditorial } from './admin-vocab-editorial';

export const metadata: Metadata = {
  title: 'Biên tập học liệu Từ vựng · Quản trị',
  description: 'Hộp chờ duyệt, so sánh phiên bản và kiểm soát xuất bản cho học liệu Từ vựng tinh chọn.',
  robots: { index: false, follow: false },
};

export default function AdminVocabEditorialPage() {
  return (
    <aver-admin-chrome active="vocab" subsection="curated">
      <AdminAccessGate><AdminVocabEditorial /></AdminAccessGate>
    </aver-admin-chrome>
  );
}

