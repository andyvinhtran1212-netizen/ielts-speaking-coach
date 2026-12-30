import { isAdminFrameV2 } from '@/lib/admin-frame-redirect';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { EXAM_DETAIL_ROUTES_READY } from '@/lib/mock-exam-detail-model.mjs';
import { MockExamDetail } from './mock-exam-detail';

export const metadata: Metadata = {
  title: 'Chi tiết kỳ thi · Admin',
  robots: { index: false, follow: false },
};

// MOCKORG-0086 FR-145 (G09-T34 Nhánh 1, mục 841 · D-1067): only active when ADMIN_FRAME_V2 is on.
export default async function MockExamDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ examId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!isAdminFrameV2()) notFound();
  const { examId } = await params;
  const query = await searchParams;
  const tab = Array.isArray(query.tab) ? query.tab[0] : query.tab;
  const sittingId = Array.isArray(query.sitting_id) ? query.sitting_id[0] : query.sitting_id;
  const reviewId = Array.isArray(query.review_id) ? query.review_id[0] : query.review_id;
  return (
    <aver-admin-chrome active="mock-tests" subsection="manage">
      <AdminAccessGate>
        <MockExamDetail
          examId={examId}
          initialTab={tab}
          initialSittingId={sittingId}
          initialReviewId={reviewId}
          routesReady={EXAM_DETAIL_ROUTES_READY}
        />
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
