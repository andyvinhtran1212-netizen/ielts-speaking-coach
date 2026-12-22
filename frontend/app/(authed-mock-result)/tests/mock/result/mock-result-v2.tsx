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
import { ResultNextSteps, type ResultExit } from '@/components/ui/result/result-next-steps';
import styles from '@/components/ui/result/result-sheet.module.css';
import { weakestSkill } from '@/lib/mock-result-model.mjs';

export const MOCK_NEXT_EXITS = [
  { key: 'next', label: 'Bài tiếp', href: '/tests', detail: 'Danh sách thi thử' },
] as const;

export interface MockNextStepsV2Props {
  finalBands?: Record<string, number | string | null> | null;
  assignedSkills?: string[] | null;
  comparisonText?: string | null;
}

export function MockSourceV2() {
  return (
    <div className={`av2-root ${styles.embed} ${styles.embedSource}`}>
      <ResultGradingSource bandSource="teacher" />
    </div>
  );
}

/** Practise the weakest skill of this sitting, or the exam list when none stands out. */
export function mockNextExits(
  finalBands: MockNextStepsV2Props['finalBands'],
  assignedSkills: MockNextStepsV2Props['assignedSkills'],
): ResultExit[] {
  const weakest = weakestSkill(finalBands, assignedSkills);
  return weakest
    ? [
      {
        key: 'next',
        label: `Luyện ${weakest.label} →`,
        href: weakest.href,
        detail: `${weakest.label} ${weakest.bandText} là kỹ năng thấp nhất lần này`,
      },
      {
        key: 'review',
        label: 'Danh sách thi thử',
        href: '/tests',
      },
    ]
    : [...MOCK_NEXT_EXITS];
}

export function MockNextStepsV2({
  finalBands = null,
  assignedSkills = null,
  comparisonText = null,
}: MockNextStepsV2Props = {}) {
  const exits = mockNextExits(finalBands, assignedSkills);

  return (
    <div className={`av2-root ${styles.embed} ${styles.embedNext}`}>
      {comparisonText ? (
        <p
          className={styles.credit}
          data-testid="mock-prior-comparison"
          style={{ marginBottom: 'var(--av2-space-3)' }}
        >
          {comparisonText}
        </p>
      ) : null}
      <ResultNextSteps exits={exits} />
    </div>
  );
}
