'use client';

// "N quá hạn" header chip (NOTIFY-0079 plan 5.1.6 / Mục 750 PR 4).
// Shown independently of notifications_enabled; hidden whenever count <= 0.
import { Icon } from '@/components/ui/icon/icon';

import styles from './notifications.module.css';

export function OverdueBadge({ count }: { count: number }) {
  if (!Number.isFinite(count) || count <= 0) return null;
  const safeCount = Math.floor(count);
  return (
    <a
      href="/course/assigned"
      className={styles.overdueBadge}
      aria-label={`${safeCount} bài tập đã quá hạn`}
    >
      <Icon name="warning" size={16} />
      <span>{safeCount} quá hạn</span>
    </a>
  );
}
