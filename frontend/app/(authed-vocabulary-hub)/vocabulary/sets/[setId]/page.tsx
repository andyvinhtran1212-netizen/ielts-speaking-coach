import { Suspense } from 'react';
import { VocabSetSwitch } from '@/components/learner/vocabulary/vocab-workspace-switch';
import { VocabularySetDetail } from './set-detail';
export const metadata = { title: 'Bộ từ — Aver Learning', robots: { index: false, follow: false } };
async function Content({ params }: { params: Promise<{ setId: string }> }) {
  const { setId } = await params;
  return <VocabSetSwitch setId={setId}><aver-chrome active="vocabulary" /><VocabularySetDetail setId={setId} /></VocabSetSwitch>;
}

export default function Page(props: { params: Promise<{ setId: string }> }) { return <Suspense fallback={<p role="status">Đang tải…</p>}><Content {...props} /></Suspense>; }
