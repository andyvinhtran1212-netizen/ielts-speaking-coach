'use client';

import dynamic from 'next/dynamic';
import { useRef, type ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

import { LastCheckupAccount } from './last-account';

const GrammarCheckupV2 = dynamic(() => import('./grammar-checkup-v2').then((m) => m.GrammarCheckupV2), {
  ssr: false,
  loading: () => <LearnerTreePending />,
});

/** `/course/grammar-checkup`: one tree for the whole visit, chosen before a session can start. */
export function GrammarCheckupSwitch({ children }: { children: ReactNode }) {
  const lastAccount = useRef('');
  return (
    <LastCheckupAccount.Provider value={lastAccount}>
      <LatchedLearnerTree v2={<GrammarCheckupV2 />} classic={children} />
    </LastCheckupAccount.Provider>
  );
}
