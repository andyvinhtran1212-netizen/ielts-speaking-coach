'use client';

// The common frame of a v2 learner page that shares its URL with an old page:
// av2 root and fonts, LearnerShell with the signed-in learner, one h1, then
// ruled blocks. Imported only by v2 pages (loaded lazily through
// `LearnerPageSwitch`), so none of this reaches the old trees.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import type { ReactNode } from 'react';

import { LearnerFrame } from '@/components/learner/learner-frame';
import { Breadcrumb, type BreadcrumbItem } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { av2FontClass } from '@/styles/av2/fonts';

import styles from './learner-page.module.css';

export function LearnerPage({ title, lead, crumbs, children }: {
  title: ReactNode;
  lead?: ReactNode;
  crumbs?: BreadcrumbItem[];
  children: ReactNode;
}) {
  return (
    <div className={`av2-root ${av2FontClass}`}>
      <LearnerFrame>
        <div className={styles.main}>
          <header className={styles.header}>
            {crumbs?.length ? <Breadcrumb items={crumbs} /> : null}
            <h1 className={styles.heading}>{title}</h1>
            {lead ? <p className={styles.lead}>{lead}</p> : null}
          </header>
          {children}
        </div>
      </LearnerFrame>
    </div>
  );
}

export function PageBlock({ id, title, note, children }: {
  id: string; title: string; note?: ReactNode; children: ReactNode;
}) {
  return (
    <section className={styles.block} aria-labelledby={id}>
      <div className={styles.blockHead}>
        <h2 id={id} className={styles.blockTitle}>{title}</h2>
        {note ? <p className={styles.meta}>{note}</p> : null}
      </div>
      {children}
    </section>
  );
}

/** A block that could not load: says so and offers "Thử lại". */
export function RetryNotice({ title, onRetry, children }: { title: string; onRetry: () => void; children?: ReactNode }) {
  return (
    <Notice
      kind="error"
      title={title}
      live="status"
      action={<Button variant="secondary" size="sm" onClick={onRetry}>Thử lại</Button>}
    >
      {children}
    </Notice>
  );
}
