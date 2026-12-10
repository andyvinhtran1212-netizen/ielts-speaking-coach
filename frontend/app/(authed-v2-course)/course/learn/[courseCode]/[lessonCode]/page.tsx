'use client';

// `/course/learn/[courseCode]/[lessonCode]` (COURSELESSON-0064 T19b, FR-040). Sits in
// the Lộ trình v2 group `(authed-v2-course)`, which already carries the
// LearnerShell. Flag on (`learnerV2Enabled(me)`): the lesson page, loaded as its
// own chunk. Flag off: the URL is replaced by the section's stand-in page and the
// lesson chunk and API are never requested.
import { Suspense, lazy, useEffect } from 'react';
import { useParams, useRouter } from 'next/navigation';

import { PageState } from '@/components/ui/page-state';
import { useLearnerMe } from '@/components/learner/learner-frame';
import { learnerV2Enabled } from '@/lib/auth-wire-model.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { documentNavigation, replaceAcrossTrees } from '@/lib/tree-replace';

const LessonPage = lazy(() => import('./lesson-page'));

/** Where flag-off learners land: the stand-in of the Lộ trình nav item. */
const COURSE_STAND_IN = '/course/assigned';

function LessonGate() {
  const router = useRouter();
  const params = useParams<{ courseCode: string; lessonCode: string }>();
  const { status: authStatus } = useAuth();
  const { status, me } = useLearnerMe();
  const accountId = status === 'ready' ? me.id || null : null;
  const enabled = authStatus === 'signed-in' && status === 'ready' && learnerV2Enabled(me);
  const leave = status === 'error' || (status === 'ready' && !enabled);
  useEffect(() => {
    if (authStatus === 'signed-out') {
      documentNavigation.replace('/login');
      return;
    }
    if (authStatus === 'signed-in' && leave) replaceAcrossTrees(router, COURSE_STAND_IN);
  }, [authStatus, leave, router]);
  const courseCode = decodeURIComponent(String(params?.courseCode ?? ''));
  const lessonCode = decodeURIComponent(String(params?.lessonCode ?? ''));
  if (!enabled || !accountId || !courseCode || !lessonCode) {
    return <PageState kind="loading" title="Đang tải bài giảng" />;
  }
  return (
    <Suspense fallback={<PageState kind="loading" title="Đang tải bài giảng" />}>
      <LessonPage key={`${accountId}/${courseCode}/${lessonCode}`} courseCode={courseCode} lessonCode={lessonCode} />
    </Suspense>
  );
}

export default function LessonRoute() {
  return (
    <Suspense fallback={<PageState kind="loading" title="Đang tải bài giảng" />}>
      <LessonGate />
    </Suspense>
  );
}
