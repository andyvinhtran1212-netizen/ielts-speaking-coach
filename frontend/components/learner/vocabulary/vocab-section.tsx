import { useId, type ReactNode } from 'react';

import styles from './vocabulary-v2.module.css';

/** The hub every vocabulary page goes back to. */
export const VOCABULARY_PARENT = { label: 'Từ vựng', href: '/vocabulary/hub' };

/** A titled block with the sheet's strong rule on top. */
export function VocabSection({ title, count, note, children }: {
  title: string;
  count?: string;
  note?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={styles.section}>
      <div className={styles.sectionHead}>
        <h2 id={id} className={styles.sectionTitle}>{title}</h2>
        {count ? <span className={styles.note}>{count}</span> : null}
      </div>
      {note ? <p className={styles.note}>{note}</p> : null}
      {children}
    </section>
  );
}
