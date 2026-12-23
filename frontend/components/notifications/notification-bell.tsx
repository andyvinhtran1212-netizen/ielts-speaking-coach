'use client';

// Header bell + anchored drawer (NOTIFY-0079 plan 5.1.6 / Mục 750 PR 4).
// Hidden completely when `summary.enabled` is false (never shows an empty bell).
import { useEffect, useId, useRef, useState } from 'react';

import { Icon } from '@/components/ui/icon/icon';
import { useLearnerShellPanel } from '@/components/ui/shell/learner-panel';
import {
  markAllNotificationsRead,
  markNotificationReadBestEffort,
  type NotificationItem,
  type NotificationSummaryResponse,
} from '@/lib/notifications-client';
import { formatBadgeCount, notificationTargetHref } from '@/lib/notification-target-model.mjs';

import { NotificationList } from './notification-list';
import styles from './notifications.module.css';

export type NotificationBellProps = {
  summary: NotificationSummaryResponse;
  hasError?: boolean;
  onRefresh: () => void;
  onNavigate?: (href: string) => void;
};

export function NotificationBell({
  summary,
  hasError = false,
  onRefresh,
  onNavigate,
}: NotificationBellProps) {
  const [open, setOpen] = useLearnerShellPanel('notifications');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [actionError, setActionError] = useState<{ message: string; retry: () => void } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const drawerId = useId();

  const navigate = (href: string) => {
    if (onNavigate) {
      onNavigate(href);
      return;
    }
    window.location.assign(href);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, setOpen]);

  // Flag off (or migration 470 not yet applied) -> hide bell completely.
  if (!summary.enabled) return null;

  const badge = hasError ? null : formatBadgeCount(summary.unread);
  const ariaLabel = !hasError && summary.unread > 0
    ? `Thông báo, ${summary.unread} chưa đọc`
    : 'Thông báo';

  const handleToggle = () => {
    // On phones (< 768px), clicking the bell opens /notifications directly.
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      navigate('/notifications');
      return;
    }
    setActionError(null);
    setOpen(!open);
  };

  const handleSelect = async (item: NotificationItem) => {
    setBusyId(item.id);
    setActionError(null);
    try {
      if (!item.read_at) {
        const updated = await markNotificationReadBestEffort(item.id);
        if (updated) onRefresh();
      }
      setOpen(false);
      navigate(notificationTargetHref(item.target));
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkAll = async () => {
    if (markingAll || hasError || summary.unread <= 0) return;
    setMarkingAll(true);
    setActionError(null);
    try {
      await markAllNotificationsRead();
      onRefresh();
    } catch {
      setActionError({
        message: 'Chưa đánh dấu đã đọc tất cả được. Bạn vui lòng thử lại.',
        retry: () => {
          void handleMarkAll();
        },
      });
    } finally {
      setMarkingAll(false);
    }
  };

  return (
    <div ref={wrapRef} className={styles.bellWrap}>
      <button
        ref={buttonRef}
        type="button"
        className={styles.bellButton}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={drawerId}
        onClick={handleToggle}
      >
        <Icon name="bell" size={20} />
        {badge ? (
          <span className={styles.bellBadge} aria-hidden="true">
            {badge}
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          id={drawerId}
          role="dialog"
          aria-label="Thông báo"
          className={styles.drawer}
        >
          <div className={styles.drawerHeader}>
            <h2 className={styles.drawerTitle}>Thông báo</h2>
            <button
              type="button"
              className={styles.drawerClose}
              aria-label="Đóng thông báo"
              onClick={() => {
                setOpen(false);
                buttonRef.current?.focus();
              }}
            >
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className={styles.drawerBody}>
            {hasError ? (
              <div className={styles.errorState} role="alert">
                <p>Chưa tải được thông báo. Bạn vui lòng thử lại.</p>
                <button type="button" className={styles.retryButton} onClick={onRefresh}>
                  <Icon name="refresh" size={16} />
                  Thử lại
                </button>
              </div>
            ) : (
              <>
                {actionError ? (
                  <div className={styles.inlineError} role="alert">
                    <p>{actionError.message}</p>
                    <button type="button" className={styles.retryButton} onClick={actionError.retry}>
                      <Icon name="refresh" size={16} />
                      Thử lại
                    </button>
                  </div>
                ) : null}
                <NotificationList
                  items={summary.latest.slice(0, 6)}
                  onSelect={handleSelect}
                  busyId={busyId}
                />
              </>
            )}
          </div>

          <div className={styles.drawerFooter}>
            <button
              type="button"
              className={styles.textButton}
              disabled={markingAll || hasError || summary.unread <= 0}
              onClick={handleMarkAll}
            >
              Đánh dấu đã đọc tất cả
            </button>
            <a href="/notifications" className={styles.primaryLink}>
              Xem tất cả
            </a>
          </div>
        </div>
      ) : null}
    </div>
  );
}
