// `/course/learn/[courseCode]/[lessonCode]` (COURSELESSON-0064 T19b, FR-040). Sits in
// the Lộ trình v2 group `(authed-v2-course)`, which already carries the
// LearnerShell. Server Component shell wraps the client LessonGate in Suspense so
// Next.js 16 cacheComponents static prerendering on VERCEL_ENV=production succeeds.
import { Suspense } from 'react';

import { PageState } from '@/components/ui/page-state';

import { LessonGate } from './lesson-gate';

export default function LessonRoute() {
  return (
    <Suspense fallback={<PageState kind="loading" title="Đang tải bài giảng" />}>
      <LessonGate />
    </Suspense>
  );
}
