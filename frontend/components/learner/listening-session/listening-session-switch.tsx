'use client';

// /listening/dictation/session and /listening/practice-run: old page or v2
// page. Opening either one starts or resumes an attempt and the learner types
// there, so the choice is latched before either tree mounts.
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

const DictationView = dynamic(
  () => import('./dictation-session-v2').then((m) => m.DictationSessionV2),
  { ssr: false, loading: () => <LearnerTreePending /> },
);
const PracticeRunView = dynamic(
  () => import('./practice-run-v2').then((m) => m.PracticeRunV2),
  { ssr: false, loading: () => <LearnerTreePending /> },
);

export function ListeningSessionSwitch({ page, children }: { page: 'dictation' | 'practice-run'; children: ReactNode }) {
  if (page === 'practice-run') return <LatchedLearnerTree v2={<PracticeRunView />} classic={children} />;
  // A saved session opens by `session_id`, and a finished one puts it in the address.
  return <LatchedLearnerTree v2={<DictationView />} classic={children} handles={['session_id']} />;
}
