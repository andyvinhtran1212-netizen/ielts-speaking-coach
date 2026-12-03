import { redirect } from 'next/navigation';

import { firstSearchParams } from '@/lib/redirect-notice-model.mjs';

export default async function AdminWritingInstructorQueuePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = firstSearchParams(await searchParams);
  const query = new URLSearchParams();
  if (params.embed === '1') query.set('embed', '1');
  if (params.mocklane === '1') query.set('mocklane', '1');
  if (params.cohort_id) query.set('cohort_id', params.cohort_id);
  if (params.q) query.set('q', params.q);
  redirect(`/admin/writing/queue${query.size ? `?${query}` : ''}`);
}
