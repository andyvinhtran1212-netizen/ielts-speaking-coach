'use client';

// Whole-area states shared by the three SachBaiTap v2 pages (sheet §4). Each one
// is the page while it shows, so it carries the page's only <h1>; the loading
// state has a visually hidden one.
import type { ReactNode } from 'react';

import { Button, PageState } from '@/components/ui';

import { LEARNER_LIST_HREF } from './exercise-book-links';
import styles from './exercise-book-v2.module.css';

export function SignInV2({ title }: { title: string }) {
  return (
    <PageState kind="locked" label="Cần đăng nhập" headingLevel={1} title={title}
      action={<Button variant="secondary" href="/login">Đăng nhập</Button>} />
  );
}

export function LoadingV2({ title }: { title: string }) {
  return (
    <>
      <h1 className={styles.hidden}>{title}</h1>
      <PageState kind="loading" title={title} />
    </>
  );
}

export function BackToListV2() {
  return <a className={styles.textAction} href={LEARNER_LIST_HREF}>Về danh sách bài</a>;
}

export function ErrorV2({ title, body, onRetry, retrying = false, children }: {
  title: string;
  body: ReactNode;
  onRetry?: () => void;
  retrying?: boolean;
  children?: ReactNode;
}) {
  return (
    <div role="alert">
      <PageState kind="error" headingLevel={1} title={title} body={body}
        action={(
          <span className={styles.actionRow}>
            {onRetry ? <Button variant="secondary" disabled={retrying} onClick={onRetry}>Thử lại</Button> : null}
            {children}
          </span>
        )} />
    </div>
  );
}
