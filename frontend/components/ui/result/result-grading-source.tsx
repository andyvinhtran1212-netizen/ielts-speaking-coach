import { ESTIMATE_LINE, gradingSourceLine } from '@/lib/result-grading-source-model.mjs';

import styles from './result-sheet.module.css';

export type ResultGradingSourceProps = {
  /** `band_source` of the feedback row (`ai` | `teacher` | `unknown`). */
  bandSource?: 'ai' | 'teacher' | 'unknown' | null;
  /** `writing_essays.review_mode`; `undefined` when the backend did not send it. */
  reviewMode?: 'ai_instant' | 'teacher_review' | null;
  /** `credit_source` of the grading entitlement, when the sheet carries it. */
  creditSource?: 'online' | 'class' | null;
  className?: string;
};

/** "Nguồn chấm" line and, for an AI band only, the practice-estimate sentence (FR-051). */
export function ResultGradingSource({ bandSource, reviewMode, creditSource, className }: ResultGradingSourceProps) {
  const line = gradingSourceLine({ bandSource, reviewMode, creditSource });
  if (!line) return null;
  return (
    <div className={className} data-testid="grading-source">
      <p className={styles.source}>
        <span className={styles.sourceLabel}>Nguồn chấm</span>
        <span className={styles.sourceText}>{line.text}</span>
      </p>
      {line.estimate ? <p className={styles.estimate}>{ESTIMATE_LINE}</p> : null}
    </div>
  );
}
