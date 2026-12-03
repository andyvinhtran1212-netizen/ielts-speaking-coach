import { redirect } from 'next/navigation';

import { writingNavigationHref } from '@/lib/admin-writing-navigation-model.mjs';
import { normalizeWritingStatusQuery, writingStatusHref } from '@/lib/admin-writing-status-model.mjs';
import { firstSearchParams, redirectNoticeHref, searchParamText } from '@/lib/redirect-notice-model.mjs';

export default async function AdminWritingStatusPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const flat = firstSearchParams(params);
  // G02-T12: without an essay, back to the queue it came from (filters kept).
  if (!searchParamText(params.essay_id) && !searchParamText(params.id)) {
    redirect(redirectNoticeHref(writingStatusHref('queue', flat)));
  }
  const normalized = normalizeWritingStatusQuery(flat);
  redirect(writingNavigationHref('status', { ...normalized, from: normalized.source }));
}
