import { retryCreditLine } from '@/lib/retry-credit-model.mjs';

import styles from './result-sheet.module.css';

export type RetryCreditLineProps = {
  /** Credits the retry uses (`RETRY_CREDIT_UNITS`). */
  units: number;
  /** Usable credits from G04; `null`/`undefined` when not measured or the read failed: no line. */
  balance?: number | null;
  id?: string;
  className?: string;
};

/** The "Làm lại sẽ dùng k lượt…" line (RESULTSHEET-0065 FR-058). Renders nothing without a known balance. */
export function RetryCreditLine({ units, balance, id, className }: RetryCreditLineProps) {
  const line = retryCreditLine(units, balance);
  if (!line) return null;
  return <p id={id} className={className ? `${styles.credit} ${className}` : styles.credit}>{line}</p>;
}
