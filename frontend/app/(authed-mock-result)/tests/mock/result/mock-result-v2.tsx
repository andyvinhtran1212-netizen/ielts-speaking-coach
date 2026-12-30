'use client';

// Result-sheet frame on the mock-exam result (RESULTSHEET-0065 T22). Drawn only
// under `learner_v2` (see `mock-result-behavior.tsx`); with the flag off none of
// this module is loaded and the sheet is unchanged.
//
// - "Nguồn chấm": a released sitting is always the examiner's grading
//   (`GET .../result` is 403 until released), so the line says "Giáo viên chấm".
// - "Làm gì tiếp": practise a banded skill, and the exam list. There is no retry,
//   review-in-place or lesson exit for a sitting; an exit without a target of its
//   own is left out (FR-050). The retry credit line belongs to a retry exit and is
//   therefore not drawn.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps, type ResultExit } from '@/components/ui/result/result-next-steps';
import styles from '@/components/ui/result/result-sheet.module.css';
import { onlyBandedSkill, weakestSkill } from '@/lib/mock-result-model.mjs';

const EXAM_LIST_EXIT: ResultExit = { key: 'review', label: 'Danh sách thi thử', href: '/tests' };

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

/** Practise the weakest skill of this sitting (or its only banded one), then the exam list. */
export function mockNextExits(
  finalBands: MockNextStepsV2Props['finalBands'],
  assignedSkills: MockNextStepsV2Props['assignedSkills'],
): ResultExit[] {
  const weakest = weakestSkill(finalBands, assignedSkills);
  const skill = weakest ?? onlyBandedSkill(finalBands, assignedSkills);
  if (!skill) return [EXAM_LIST_EXIT];
  return [
    {
      key: 'next',
      label: `Luyện ${skill.label} →`,
      href: skill.href,
      ...(weakest && !weakest.allTied
        ? { detail: `${weakest.label} ${weakest.bandText} là ${weakest.tiedCount > 1 ? 'một trong các kỹ năng' : 'kỹ năng'} thấp nhất lần này` }
        : {}),
    },
    EXAM_LIST_EXIT,
  ];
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
