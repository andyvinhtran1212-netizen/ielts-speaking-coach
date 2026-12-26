// `/course/learn/[courseCode]/[lessonCode]` (COURSELESSON-0064 T19b, FR-040). Sits in
// the Lộ trình v2 group `(authed-v2-course)`, which already carries the
// LearnerShell. Server Component shell wraps the client LessonGate in Suspense so
// Next.js 16 cacheComponents static prerendering on VERCEL_ENV=production succeeds.
import type { Metadata } from 'next';
import { Suspense } from 'react';

import { PageState } from '@/components/ui/page-state';
import { LESSON_TAB_TITLE } from '@/lib/course-learner-model.mjs';

import { LessonGate } from './lesson-gate';

// Shown while the lesson loads and when it is refused; the lesson's own name needs
// course access, so only the loaded page puts it in the tab.
export const metadata: Metadata = { title: LESSON_TAB_TITLE };

export default function LessonRoute() {
  return (
    <Suspense fallback={<PageState kind="loading" title="Đang tải bài giảng" />}>
      <LessonGate />
    </Suspense>
  );
}
