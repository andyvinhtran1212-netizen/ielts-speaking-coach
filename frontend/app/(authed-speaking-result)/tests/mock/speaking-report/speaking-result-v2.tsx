'use client';

// Result-sheet frame on the mock-exam Speaking report (RESULTSHEET-0065 T22).
// Drawn only under `learner_v2`; with the flag off this module is not loaded.
//
// - "Nguồn chấm": the report is the examiner's own note on a released sitting,
//   so the line is "Giáo viên chấm" (not an AI grade).
// - The note carries no list of fixable mistakes and no mistake codes, so no
//   learn link (`fixLink`) is drawn: nothing is guessed. There is no retry for a
//   sitting's Speaking part, hence no retry exit and no retry credit line.
// - "Bài tiếp" / "Luyện tiếp": reads `/api/student/today` for `next_lesson`, falling back to the Speaking hub.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useMemo } from 'react';

import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import { useTodayNextLesson } from '@/components/ui/result/use-today-next-lesson';
import styles from '@/components/ui/result/result-sheet.module.css';
import { resultExits } from '@/lib/result-next-step-model.mjs';

export function SpeakingSourceV2() {
  return (
    <div className={`av2-root ${styles.embed} ${styles.embedSource}`}>
      <ResultGradingSource bandSource="teacher" />
    </div>
  );
}

export function SpeakingNextStepsV2() {
  const nextLesson = useTodayNextLesson();
  const exits = useMemo(
    () => resultExits({ skill: 'speaking', hasAnnotations: false, retryHref: null, nextLesson }),
    [nextLesson],
  );
  return (
    <div className={`av2-root ${styles.embed} ${styles.embedNext}`}>
      <ResultNextSteps exits={exits as any} />
    </div>
  );
}
