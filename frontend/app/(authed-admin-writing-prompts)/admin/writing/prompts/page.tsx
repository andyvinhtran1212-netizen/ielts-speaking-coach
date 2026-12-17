import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { redirectUnderAdminFrameV2 } from '@/lib/admin-frame-redirect';

import { AdminWritingPrompts } from './admin-writing-prompts';

export const metadata: Metadata = {
  title: 'Kho đề Writing · Admin',
  description: 'Quản lý prompt Writing và duyệt đáp án hình Task 1 Academic.',
  robots: { index: false, follow: false },
};

export default async function AdminWritingPromptsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  redirectUnderAdminFrameV2('/admin/writing/prompts', {
    task_type: typeof params.task_type === 'string' ? params.task_type : undefined,
    difficulty: typeof params.difficulty === 'string' ? params.difficulty : undefined,
    status: typeof params.status === 'string' ? params.status : undefined,
    visibility: typeof params.visibility === 'string' ? params.visibility : undefined,
    course: typeof params.course === 'string' ? params.course : undefined,
    q: typeof params.q === 'string' ? params.q : undefined,
  });
  return <aver-admin-chrome active="writing" subsection="prompts">
    <AdminAccessGate>
      <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status"><p className="adm-access-state__message">Đang mở kho đề Writing…</p></div>}>
        <AdminWritingPrompts />
      </Suspense>
    </AdminAccessGate>
  </aver-admin-chrome>;
}
