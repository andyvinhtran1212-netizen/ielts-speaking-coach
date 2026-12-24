'use client';

// /vocabulary/sets/[setId] and /vocabulary/study/[sessionId]: old page or v2
// page. A set starts sessions and a session takes answers, so the choice is
// latched before either tree mounts. Drafts and lost acknowledgements are kept
// per account in this tab, so a remount for another account carries nothing over.
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

const SetView = dynamic(
  () => import('./vocab-set-v2').then((m) => m.VocabSetV2),
  { ssr: false, loading: () => <LearnerTreePending /> },
);
const StudyView = dynamic(
  () => import('./vocab-study-v2').then((m) => m.VocabStudyV2),
  { ssr: false, loading: () => <LearnerTreePending /> },
);

export function VocabSetSwitch({ setId, children }: { setId: string; children: ReactNode }) {
  return <LatchedLearnerTree v2={<SetView setId={setId} />} classic={children} />;
}

export function VocabStudySwitch({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  return <LatchedLearnerTree v2={<StudyView sessionId={sessionId} />} classic={children} />;
}
