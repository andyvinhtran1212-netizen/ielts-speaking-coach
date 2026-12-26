'use client';

// /vocabulary/flashcards, /vocabulary/fill-in and /course/vocabulary: old page
// or v2 page. All three hold typed text or an open attempt, so the choice is
// latched before either tree mounts.
import dynamic from 'next/dynamic';
import type { ComponentType, ReactNode } from 'react';

import { LatchedLearnerTree, LearnerTreePending } from '@/components/learner/latched-learner-tree';

const loading = () => <LearnerTreePending />;

const PAGES = {
  flashcards: dynamic(() => import('./flashcard-stacks-v2').then((m) => m.FlashcardStacksV2), { ssr: false, loading }),
  'fill-in': dynamic(() => import('./fill-in-v2').then((m) => m.FillInV2), { ssr: false, loading }),
  'course-lesson': dynamic(() => import('./advanced-lesson-v2').then((m) => m.AdvancedLessonV2), { ssr: false, loading }),
} satisfies Record<string, ComponentType>;

export function VocabToolsSwitch({ page, children }: { page: keyof typeof PAGES; children: ReactNode }) {
  const View = PAGES[page];
  return <LatchedLearnerTree v2={<View />} classic={children} />;
}
