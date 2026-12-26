import { isAdminFrameV2 } from '@/lib/admin-frame-redirect';
import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { ContentSkillPage } from '@/components/admin/content/content-skill-page';
import { AdminListeningContent } from './admin-listening-content';

export const metadata: Metadata = {
  title: 'Nội dung Listening · Admin',
  description: 'Kiểm định trạng thái nội dung, audio và exercise của thư viện Listening.',
  robots: { index: false, follow: false },
};

export default function AdminListeningPage() {
  if (isAdminFrameV2()) {
    return (
      <aver-admin-chrome active="listening">
        <AdminAccessGate>
          <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status">Đang mở nội dung Listening…</div>}>
            <ContentSkillPage skill="listening" />
          </Suspense>
        </AdminAccessGate>
      </aver-admin-chrome>
    );
  }
  return <aver-admin-chrome active="listening" subsection="content"><AdminAccessGate><AdminListeningContent /></AdminAccessGate></aver-admin-chrome>;
}
