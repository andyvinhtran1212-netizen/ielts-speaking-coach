import { pendingProgress } from '@/lib/result-pending-model.mjs';

import styles from './result-sheet.module.css';

export type ResultPendingReviewProps = {
  /** `writing_essays.status`. */
  status: string;
  /** `writing_essays.review_mode`; `undefined` when the backend did not send it. */
  reviewMode?: 'ai_instant' | 'teacher_review' | null;
  /** When the essay was handed in, already formatted. */
  submittedAt?: string;
  /** Where the back link goes. */
  backHref?: string;
  /** Text of the back link. */
  backLabel?: string;
  className?: string;
};

/**
 * Waiting state of a Writing sheet: ordered progress steps, no band, no criteria,
 * no feedback (RESULTSHEET-0065 FR-052). Renders nothing for a status that is
 * not waiting.
 */
export function ResultPendingReview({ status, reviewMode, submittedAt, backHref, backLabel = 'Quay lại', className }: ResultPendingReviewProps) {
  const progress = pendingProgress({ status, reviewMode });
  if (!progress) return null;
  const { steps, currentIndex, note } = progress;
  return (
    <section className={className ? `${styles.pending} ${className}` : styles.pending} aria-labelledby="result-pending-title" role="status">
      <h2 id="result-pending-title" className={styles.pendingTitle}>{steps[currentIndex].label}</h2>
      <ol className={styles.steps} aria-label="Tiến trình bài viết">
        {steps.map((step, index) => {
          const state = index < currentIndex ? styles.stepDone : index === currentIndex ? styles.stepCurrent : '';
          return (
            <li key={step.key} className={`${styles.step} ${state}`} aria-current={index === currentIndex ? 'step' : undefined}>
              {step.label}
            </li>
          );
        })}
      </ol>
      <p className={styles.pendingNote}>{note}</p>
      {submittedAt ? <p className={styles.pendingMeta}>Đã nộp: {submittedAt}</p> : null}
      {backHref ? <a className={styles.back} href={backHref}>{backLabel}</a> : null}
    </section>
  );
}
