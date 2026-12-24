'use client';

// /reading/vocab/[slug] and /reading/skill/[slug]: old page or v2 page. The
// learner answers here, so the choice is latched before either tree mounts. The
// latch remounts the page when another account signs in; `memory` lives above
// it so either tree still clears the previous account's tab draft.
import dynamic from 'next/dynamic';
import { useRef, type ReactNode } from 'react';

import {
  ReadingAccountMemoryContext, type Library, type ReadingAccountMemory,
} from '@/app/(authed-reading)/reading/reading-detail';
import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

const View = dynamic(
  () => import('./reading-detail-v2').then((m) => m.ReadingDetailV2),
  { ssr: false, loading: () => <LearnerTreePending /> },
);

export function ReadingDetailSwitch({ library, slug, children }: { library: Library; slug: string; children: ReactNode }) {
  const memory = useRef<ReadingAccountMemory>({ previous: null, confirmed: null });
  return (
    <ReadingAccountMemoryContext.Provider value={memory.current}>
      <LatchedLearnerTree v2={<View library={library} slug={slug} />} classic={children} />
    </ReadingAccountMemoryContext.Provider>
  );
}
