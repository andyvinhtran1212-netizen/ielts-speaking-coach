// COURSELESSON-0064 FR-049 — `/courses/[slug]/preview/[lessonCode]`, one public preview lesson
// (sheet BaiHocThu). No account needed.
//
// Behind the build flag AVER_PUBLIC_COMMERCE (PUBLICSITE-0059 FR-029): off → 404. Anything the
// API does not hand out as a preview (unknown or non-public course, lesson not published or not a
// preview) is one 404: proxy.ts answers the real HTTP status first (the layout prerenders a
// shell, so notFound() here alone gives 200 + noindex); the page still calls notFound() for a
// lesson that disappears between the two reads. `noindex` until the owner decides (open question 5).
// The server reads the guest view (cached, no token); a signed-in learner who already has the
// course is sent on to the lesson page by the browser (PreviewPage).
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { getCourse, getPreviewLesson } from '@/lib/commerce-api';
import { publicCommerceEnabled } from '@/lib/public-commerce.mjs';
import { getSiteInfo } from '@/lib/site-info';
import { emptySiteInfo } from '@/lib/site-info-model.mjs';

import { PreviewPage } from './preview-page';

export const instant = false;

type Params = { params: Promise<{ slug: string; lessonCode: string }> };

async function lessonOr404(params: Params['params']) {
  if (!publicCommerceEnabled()) notFound();
  const { slug, lessonCode } = await params;
  const lesson = await getPreviewLesson(slug, lessonCode);
  if (!lesson) notFound();
  return { slug, lessonCode, lesson };
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { lesson } = await lessonOr404(params);
  return {
    title: `${lesson.title} — Học thử — Aver Learning`,
    robots: { index: false, follow: false },
  };
}

export default async function PreviewLessonPage({ params }: Params) {
  const { slug } = await params;
  const [{ lessonCode, lesson }, course, site] = await Promise.all([
    lessonOr404(params),
    publicCommerceEnabled() ? getCourse(slug).catch(() => null) : Promise.resolve(null),
    getSiteInfo().catch(() => emptySiteInfo()),
  ]);
  return (
    <PreviewPage
      slug={slug}
      lessonCode={lessonCode}
      lesson={lesson}
      course={course}
      ordersOpen={(site ?? emptySiteInfo()).orders_open}
    />
  );
}
