import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { redirectUnderAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { AdminSpeakingTopics } from './admin-speaking-topics';

export const metadata: Metadata = { title: 'Topics Speaking · Admin', robots: { index: false, follow: false } };

export default async function AdminSpeakingTopicsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  redirectUnderAdminFrameV2('/admin/speaking/topics', {
    part: typeof params.part === 'string' ? params.part : undefined,
    q: typeof params.q === 'string' ? params.q : undefined,
    topic: typeof params.topic === 'string' ? params.topic : undefined,
  });
  return <aver-admin-chrome active="speaking" subsection="topics"><AdminAccessGate><AdminSpeakingTopics /></AdminAccessGate></aver-admin-chrome>;
}
