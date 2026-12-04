import { redirect } from 'next/navigation';

import { firstSearchParams } from '@/lib/redirect-notice-model.mjs';

import { instructorViewToQueueContext, writingQueueSearch } from '@/lib/admin-writing-navigation-model.mjs';

export default async function AdminWritingInstructorQueuePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = firstSearchParams(await searchParams);
  const search = writingQueueSearch(instructorViewToQueueContext(params));
  redirect(`/admin/writing/queue${search ? `?${search}` : ''}`);
}
