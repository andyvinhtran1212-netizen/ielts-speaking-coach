'use client';

import { useId, useState } from 'react';

import { Icon } from '@/components/ui';

import styles from './home.module.css';

/**
 * Câu hỏi thường gặp (TrangChuCongKhai mục 6): the first question open, any
 * number open at once, each button carries aria-expanded. Every answer is in
 * the server HTML (`hidden` while closed), so a search engine reads them all.
 */
export function HomeFaq({ items }: { items: { q: string; a: string }[] }) {
  const base = useId();
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set([0]));
  const toggle = (i: number) => setOpen((was) => {
    const next = new Set(was);
    if (!next.delete(i)) next.add(i);
    return next;
  });
  return (
    <div className={styles.faq}>
      {items.map((item, i) => {
        const on = open.has(i);
        const panel = `${base}-a${i}`;
        return (
          <div key={item.q} className={styles.faqItem}>
            <h3 className={styles.faqQ}>
              <button type="button" className={styles.faqButton} aria-expanded={on} aria-controls={panel} onClick={() => toggle(i)}>
                <span>{item.q}</span>
                <Icon name={on ? 'minus' : 'plus'} size={20} />
              </button>
            </h3>
            <p id={panel} hidden={!on} className={styles.faqA}>{item.a}</p>
          </div>
        );
      })}
    </div>
  );
}
