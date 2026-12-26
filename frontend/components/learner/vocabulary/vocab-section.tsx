import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';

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

/** Wraps content that is swapped in place: when `view` changes after the first
 *  one, focus and scroll go to the top of it. `null` means nothing to read yet. */
export function useFocusOnChange(view: string | null): RefObject<HTMLDivElement | null> {
  const top = useRef<HTMLDivElement>(null);
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (view === null) return;
    const changed = shown.current !== null && shown.current !== view;
    shown.current = view;
    if (!changed) return;
    top.current?.focus({ preventScroll: true });
    top.current?.scrollIntoView?.({ block: 'start' });
  }, [view]);
  return top;
}
