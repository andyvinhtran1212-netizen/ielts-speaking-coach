import type { ReactNode } from 'react';

import { Button } from '../button';

import styles from './result-sheet.module.css';

export type ResultExit = {
  key: 'review' | 'retry' | 'next';
  label: string;
  /** Target link for link exits; omit when providing an action `onClick` instead. */
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  loading?: boolean;
  loadingLabel?: string;
  /** Title of the item behind "Bài tiếp" / "Luyện tiếp" (assignment, lesson, or skill hub). */
  detail?: string;
};

export type ResultNextStepsProps = {
  /** `resultExits(ctx)` of `result-next-step-model.mjs`: an exit without a target is already left out. */
  exits: ResultExit[];
  /** Content under the "Làm lại" exit, e.g. `<RetryCreditLine/>` and `<CreditsEmptyNotice/>`. */
  retryExtra?: ReactNode;
  className?: string;
};

/** "Làm gì tiếp": review, retry, next (RESULTSHEET-0065 FR-050). Renders nothing when there is no exit. */
export function ResultNextSteps({ exits, retryExtra, className }: ResultNextStepsProps) {
  if (!Array.isArray(exits) || exits.length === 0) return null;
  return (
    <section className={className ? `${styles.next} ${className}` : styles.next} aria-labelledby="result-next-title">
      <h2 id="result-next-title" className={styles.nextTitle}>Làm gì tiếp</h2>
      <ul className={styles.exits}>
        {exits.map((exit) => (
          <li key={exit.key} className={styles.exit} data-exit={exit.key}>
            {exit.href != null ? (
              <Button href={exit.href} variant={exit.key === 'next' ? 'primary' : 'secondary'} size="md">{exit.label}</Button>
            ) : (
              <Button
                type="button"
                onClick={exit.onClick}
                disabled={exit.disabled}
                loading={exit.loading}
                loadingLabel={exit.loadingLabel}
                variant={exit.key === 'next' ? 'primary' : 'secondary'}
                size="md"
              >
                {exit.label}
              </Button>
            )}
            {exit.detail ? <p className={styles.exitDetail}>{exit.detail}</p> : null}
            {exit.key === 'retry' ? retryExtra : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
