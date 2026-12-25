import type { Metadata } from 'next';
import { Suspense } from 'react';

import { ReviewV2Shell } from '@/components/review-v2/review-v2-shell';

import { ProgrammeResult } from './programme-result';

export const metadata: Metadata = { title: 'Tự đối chiếu Listening — Aver Learning', robots: { index: false, follow: false } };

async function ProgrammeResultRoute({ params }: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await params;
  // Item 491: the account's flag picks the tree; off → the page as today.
  return <ReviewV2Shell><ProgrammeResult attemptId={attemptId} /></ReviewV2Shell>;
}

export default function ProgrammeResultPage({ params }: { params: Promise<{ attemptId: string }> }) {
  return (
    <Suspense fallback={<main className="programme-result programme-result-state" role="status">Đang mở phần tự đối chiếu…</main>}>
      <ProgrammeResultRoute params={params} />
    </Suspense>
  );
}
