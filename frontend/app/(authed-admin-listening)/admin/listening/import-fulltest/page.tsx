import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import HydratedSignal from '@/components/hydrated-signal';

import { AdminListeningFulltestImport } from './admin-listening-fulltest-import';

export const metadata: Metadata = {
  title: 'Nhập đề thi đầy đủ · Admin Listening',
  description: 'Kiểm định bộ bốn tệp, xem đáp án và lưu đề Listening bằng đối chiếu canonical.',
  robots: { index: false, follow: false },
};

export default function AdminListeningFulltestImportPage() {
  return <>
    <HydratedSignal />
    <aver-admin-chrome active="listening" subsection="tests">
      <AdminAccessGate><AdminListeningFulltestImport /></AdminAccessGate>
    </aver-admin-chrome>
  </>;
}
