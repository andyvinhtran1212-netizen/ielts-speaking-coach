'use client';

// /notifications — full learner notification feed (NOTIFY-0079 / G11-T11).
// Reachable without activation gate (FR-010). Signed-out visitors redirect to /login.
// Note: `?open=` handling for `broadcast`/`survey` targets is deferred to a follow-up PR
// until those notification producers ship.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { NotificationList } from '@/components/notifications/notification-list';
import { Icon } from '@/components/ui/icon/icon';
import { cx } from '@/components/ui/cx';
import { useAuth } from '@/lib/auth/auth-provider';
import {
  fetchNotificationsList,
  markAllNotificationsRead,
  markNotificationReadBestEffort,
  useNotificationsSummary,
  type NotificationItem,
} from '@/lib/notifications-client';
import {
  NOTIFICATION_FILTERS,
  notificationTargetHref,
} from '@/lib/notification-target-model.mjs';
import styles from '@/components/notifications/notifications.module.css';

type InlineActionError = {
  message: string;
  retry: () => void;
};

export function NotificationsPage() {
  const { status, user } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeKind = searchParams?.get('kind') ?? '';
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const activeKey = `${accountId ?? ''}\u0000${activeKind}`;

  const { state: summaryState, refresh: refreshSummary } = useNotificationsSummary(accountId);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<InlineActionError | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // Monotonic generation + active filter/account refs prevent late "Xem thêm"
  // responses from mixing into a newly selected filter or account.
  const requestGenRef = useRef(0);
  const activeKeyRef = useRef(activeKey);
  const loadedKeyRef = useRef<string | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  activeKeyRef.current = activeKey;

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  useEffect(() => {
    if (!accountId) return undefined;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    requestGenRef.current += 1;
    const gen = requestGenRef.current;
    const key = `${accountId}\u0000${activeKind}`;
    const abort = new AbortController();

    if (loadedKeyRef.current !== key) {
      setItems([]);
      setNextCursor(null);
      loadedKeyRef.current = key;
    }
    setLoading(true);
    setLoadingMore(false);
    setLoadError(null);
    setActionError(null);

    fetchNotificationsList({ kind: activeKind || undefined, limit: 20 }, abort.signal).then(
      (res) => {
        if (abort.signal.aborted || gen !== requestGenRef.current || activeKeyRef.current !== key) return;
        setItems(res.items ?? []);
        setNextCursor(res.next_cursor ?? null);
        setLoading(false);
      },
      () => {
        if (abort.signal.aborted || gen !== requestGenRef.current || activeKeyRef.current !== key) return;
        setLoadError('Chưa tải được danh sách thông báo. Bạn vui lòng thử lại.');
        setLoading(false);
      },
    );
    return () => {
      abort.abort();
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, [accountId, activeKind, reloadTick]);

  const reload = useCallback(() => {
    setReloadTick((n) => n + 1);
    refreshSummary();
  }, [refreshSummary]);

  const handleLoadMore = useCallback(async () => {
    if (!accountId || !nextCursor || loadingMore) return;
    const gen = requestGenRef.current;
    const key = activeKeyRef.current;
    const cursor = nextCursor;
    const kind = activeKind || undefined;
    const abort = new AbortController();
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = abort;

    setLoadingMore(true);
    setActionError(null);
    try {
      const res = await fetchNotificationsList({ kind, cursor, limit: 20 }, abort.signal);
      if (abort.signal.aborted || gen !== requestGenRef.current || activeKeyRef.current !== key) return;
      setItems((prev) => [...prev, ...(res.items ?? [])]);
      setNextCursor(res.next_cursor ?? null);
    } catch {
      if (abort.signal.aborted || gen !== requestGenRef.current || activeKeyRef.current !== key) return;
      setActionError({
        message: 'Chưa tải thêm được thông báo. Bạn vui lòng thử lại.',
        retry: () => {
          void handleLoadMore();
        },
      });
    } finally {
      if (loadMoreAbortRef.current === abort) {
        loadMoreAbortRef.current = null;
      }
      if (!abort.signal.aborted && gen === requestGenRef.current && activeKeyRef.current === key) {
        setLoadingMore(false);
      }
    }
  }, [accountId, activeKind, loadingMore, nextCursor]);

  const handleSelect = async (item: NotificationItem) => {
    setBusyId(item.id);
    setActionError(null);
    try {
      if (!item.read_at) {
        const updated = await markNotificationReadBestEffort(item.id);
        if (updated) {
          setItems((prev) =>
            prev.map((row) => (row.id === item.id ? { ...row, read_at: updated.read_at } : row)),
          );
          refreshSummary();
        }
      }
      window.location.assign(notificationTargetHref(item.target));
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkAll = useCallback(async () => {
    if (markingAll) return;
    setMarkingAll(true);
    setActionError(null);
    try {
      await markAllNotificationsRead();
      reload();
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
  }, [markingAll, reload]);

  const handleFilter = (kind: string) => {
    router.push(kind ? `/notifications?kind=${encodeURIComponent(kind)}` : '/notifications');
  };

  const unread = summaryState.status === 'ready' && !summaryState.error
    ? summaryState.summary.unread
    : items.filter((i) => !i.read_at).length;
  const overdue = summaryState.status === 'ready'
    && !summaryState.error
    && typeof summaryState.summary.overdue === 'number'
    ? summaryState.summary.overdue
    : 0;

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
        {loadError ? (
          <div className={styles.errorState} role="alert">
            <p>{loadError}</p>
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
            <NotificationList items={items} onSelect={handleSelect} busyId={busyId} />
          </>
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
