'use client';

// /notifications — full learner notification feed (NOTIFY-0079 / G11-T11).
// Reachable without activation gate (FR-010). Signed-out visitors redirect to /login.
import { useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { NotificationList } from '@/components/notifications/notification-list';
import { Icon } from '@/components/ui/icon/icon';
import { cx } from '@/components/ui/cx';
import { useAuth } from '@/lib/auth/auth-provider';
import {
  fetchNotificationsList,
  markAllNotificationsRead,
  markNotificationRead,
  useNotificationsSummary,
  type NotificationItem,
} from '@/lib/notifications-client';
import {
  NOTIFICATION_FILTERS,
  notificationTargetHref,
} from '@/lib/notification-target-model.mjs';
import styles from '@/components/notifications/notifications.module.css';

export function NotificationsPage() {
  const { status, user } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeKind = searchParams?.get('kind') ?? '';
  const accountId = status === 'signed-in' ? user?.id ?? null : null;

  const { state: summaryState, refresh: refreshSummary } = useNotificationsSummary(accountId);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  useEffect(() => {
    if (!accountId) return undefined;
    const abort = new AbortController();
    setLoading(true);
    setError(null);
    fetchNotificationsList({ kind: activeKind || undefined, limit: 20 }, abort.signal).then(
      (res) => {
        if (abort.signal.aborted) return;
        setItems(res.items ?? []);
        setNextCursor(res.next_cursor ?? null);
        setLoading(false);
      },
      () => {
        if (abort.signal.aborted) return;
        setError('Chưa tải được danh sách thông báo. Bạn vui lòng thử lại.');
        setLoading(false);
      },
    );
    return () => abort.abort();
  }, [accountId, activeKind, reloadTick]);

  const reload = useCallback(() => {
    setReloadTick((n) => n + 1);
    refreshSummary();
  }, [refreshSummary]);

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await fetchNotificationsList({
        kind: activeKind || undefined,
        cursor: nextCursor,
        limit: 20,
      });
      setItems((prev) => [...prev, ...(res.items ?? [])]);
      setNextCursor(res.next_cursor ?? null);
    } catch {
      setError('Chưa tải thêm được thông báo. Bạn vui lòng thử lại.');
    } finally {
      setLoadingMore(false);
    }
  };

  const handleSelect = async (item: NotificationItem) => {
    setBusyId(item.id);
    setError(null);
    try {
      if (!item.read_at) {
        const updated = await markNotificationRead(item.id);
        setItems((prev) =>
          prev.map((row) => (row.id === item.id ? { ...row, read_at: updated.read_at } : row)),
        );
        refreshSummary();
      }
      window.location.assign(notificationTargetHref(item.target));
    } catch {
      setError('Chưa đánh dấu đã đọc được. Bạn vui lòng thử lại.');
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkAll = async () => {
    if (markingAll) return;
    setMarkingAll(true);
    setError(null);
    try {
      await markAllNotificationsRead();
      reload();
    } catch {
      setError('Chưa đánh dấu đã đọc tất cả được. Bạn vui lòng thử lại.');
    } finally {
      setMarkingAll(false);
    }
  };

  const handleFilter = (kind: string) => {
    router.push(kind ? `/notifications?kind=${encodeURIComponent(kind)}` : '/notifications');
  };

  const unread = summaryState.status === 'ready'
    ? summaryState.summary.unread
    : items.filter((i) => !i.read_at).length;
  const overdue = summaryState.status === 'ready' ? summaryState.summary.overdue : 0;

  return (
    <section className={styles.page} aria-label="Thông báo">
      <header className={styles.pageHeader}>
        <h1 className={styles.pageTitle}>Thông báo</h1>
        <button
          type="button"
          className={styles.textButton}
          disabled={markingAll || unread <= 0}
          onClick={handleMarkAll}
        >
          Đánh dấu đã đọc tất cả
        </button>
      </header>

      {overdue > 0 ? (
        <div className={styles.overdueBanner} role="status">
          <span>
            Bạn đang có <strong>{overdue}</strong> bài tập đã quá hạn chưa nộp.
          </span>
          <a href="/course/assigned" className={styles.primaryLink}>
            Xem bài được giao
          </a>
        </div>
      ) : null}

      <div className={styles.filterBar} role="group" aria-label="Lọc thông báo">
        {NOTIFICATION_FILTERS.map((f) => {
          const active = activeKind === f.kind;
          return (
            <button
              key={f.kind || 'all'}
              type="button"
              className={cx(styles.filterButton, active && styles.filterActive)}
              aria-pressed={active}
              onClick={() => handleFilter(f.kind)}
            >
              {f.label}
            </button>
          );
        })}
      </div>

      <div className={styles.card}>
        {error ? (
          <div className={styles.errorState} role="alert">
            <p>{error}</p>
            <button type="button" className={styles.retryButton} onClick={reload}>
              <Icon name="refresh" size={16} />
              Thử lại
            </button>
          </div>
        ) : loading ? (
          <div className={styles.emptyState}>
            <p>Đang tải thông báo…</p>
          </div>
        ) : (
          <NotificationList items={items} onSelect={handleSelect} busyId={busyId} />
        )}
      </div>

      {nextCursor ? (
        <div className={styles.loadMoreWrap}>
          <button
            type="button"
            className={styles.loadMoreButton}
            disabled={loadingMore}
            onClick={handleLoadMore}
          >
            {loadingMore ? 'Đang tải…' : 'Xem thêm'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
