'use client';

// /vocabulary/learn/[unitSlug]: old lesson or v2 lesson. The lesson has answer
// fields, so the choice is latched before either tree mounts.
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

const VocabUnitV2 = dynamic(
  () => import('./vocab-unit-v2').then((m) => m.VocabUnitV2),
  { ssr: false, loading: () => <LearnerTreePending /> },
);

export function VocabUnitSwitch({ unitSlug, children }: { unitSlug: string; children: ReactNode }) {
  return <LatchedLearnerTree v2={<VocabUnitV2 unitSlug={unitSlug} />} classic={children} />;
}
