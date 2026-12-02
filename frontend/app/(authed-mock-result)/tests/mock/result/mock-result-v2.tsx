'use client';

// Result-sheet frame on the mock-exam result (RESULTSHEET-0065 T22). Drawn only
// under `learner_v2` (see `mock-result-behavior.tsx`); with the flag off none of
// this module is loaded and the sheet is unchanged.
//
// - "Nguồn chấm": a released sitting is always the examiner's grading
//   (`GET .../result` is 403 until released), so the line says "Giáo viên chấm".
// - "Làm gì tiếp": the exam list. There is no retry, review-in-place or lesson
//   exit for a sitting, so only "Bài tiếp" is offered; the retry credit line
//   belongs to a retry exit and is therefore not drawn.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import styles from '@/components/ui/result/result-sheet.module.css';

export const MOCK_NEXT_EXITS = [
  { key: 'next', label: 'Bài tiếp', href: '/tests', detail: 'Danh sách thi thử' },
] as const;

export function MockSourceV2() {
  return (
    <div className={`av2-root ${styles.embed} ${styles.embedSource}`}>
      <ResultGradingSource bandSource="teacher" />
    </div>
  );
}

export function MockNextStepsV2() {
  return (
    <div className={`av2-root ${styles.embed} ${styles.embedNext}`}>
      <ResultNextSteps exits={[...MOCK_NEXT_EXITS]} />
    </div>
  );
}
