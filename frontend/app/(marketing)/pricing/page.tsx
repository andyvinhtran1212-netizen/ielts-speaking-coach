import { redirect } from 'next/navigation';

import { coursesHref } from '@/lib/public-commerce.mjs';

/**
 * Pricing is a server redirect so visitors never receive the unreleased
 * pricing UI (PUBLICSITE-0059 FR-029, G05-T16): with the build flag
 * AVER_PUBLIC_COMMERCE on it goes to the course catalogue, otherwise it stays
 * closed and goes to the homepage. Both are temporary (307).
 */
export default function PricingPage() {
  redirect(coursesHref(undefined, { fallback: '/' }) ?? '/');
}
