import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';

import { AdminLessonPreview } from './admin-lesson-preview';

export const metadata: Metadata = {
  title: 'Xem trước bài học · Admin',
  robots: { index: false, follow: false },
};

export default async function AdminLessonPreviewPage({
  params,
}: {
  params: Promise<{ id: string; lessonId: string }>;
}) {
  const { id, lessonId } = await params;
  return (
    <aver-admin-chrome active="courses">
      <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status"><p className="adm-access-state__message">Đang mở bài học…</p></div>}>
        <AdminAccessGate>
          <AdminLessonPreview productId={id} lessonId={lessonId} />
        </AdminAccessGate>
      </Suspense>
    </aver-admin-chrome>
  );
}
