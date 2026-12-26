import type { Metadata } from 'next';

import { VocabToolsSwitch } from '@/components/learner/vocabulary/vocab-tools-switch';

import { AdvancedVocabularyLesson } from './advanced-vocabulary-lesson';

export const metadata: Metadata = {
  title: 'Advanced Vocabulary — Aver Learning',
  robots: { index: false, follow: false },
};

export default function AdvancedVocabularyPage() {
  return (
    <VocabToolsSwitch page="course-lesson">
      {/* @ts-ignore — custom element supplied by the shared student chrome. */}
      <aver-chrome active="class" />
      <AdvancedVocabularyLesson />
    </VocabToolsSwitch>
  );
}
