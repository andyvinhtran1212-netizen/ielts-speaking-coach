'use client';

// Typed browser client + polling hook for learner notifications (NOTIFY-0079 / G11-T11).
// Uses frontend/lib/browser-api.ts and OpenAPI schemas from frontend/types/api.d.ts.
import { useCallback, useEffect, useState } from 'react';

import { getBrowserJson, postBrowserJsonAt } from '@/lib/browser-api';
import type { components } from '@/types/api';

export type NotificationItem = components['schemas']['NotificationOut'];
export type NotificationListResponse = components['schemas']['NotificationListOut'];
// PR 2 returns `overdue: number | null` when overdue counting fails or is stale (keep bell intact).
export type NotificationSummaryResponse = Omit<components['schemas']['NotificationSummaryOut'], 'overdue'> & {
  overdue: number | null;
};
export type NotificationReadResponse = components['schemas']['NotificationReadOut'];
export type NotificationReadAllResponse = components['schemas']['NotificationReadAllOut'];

const DEFAULT_POLL_SECONDS = 60;
const READ_BEFORE_NAV_TIMEOUT_MS = 1500;

export function getNotifyPollMs(): number {
  if (typeof window === 'undefined') return DEFAULT_POLL_SECONDS * 1000;
  const cfg = (window as { __AVER_RUNTIME_CONFIG__?: { notifyPollSeconds?: unknown } }).__AVER_RUNTIME_CONFIG__;
  const raw = Number(cfg?.notifyPollSeconds);
  const seconds = Number.isFinite(raw) && raw >= 10 ? raw : DEFAULT_POLL_SECONDS;
  return seconds * 1000;
}

export function fetchNotificationsSummary(signal?: AbortSignal): Promise<NotificationSummaryResponse> {
  return getBrowserJson('/api/notifications/summary', undefined, signal, { noRedirect: true });
}

export function fetchNotificationsList(
  options: { kind?: string; cursor?: string | null; limit?: number } = {},
  signal?: AbortSignal,
): Promise<NotificationListResponse> {
  const query = new URLSearchParams();
  if (options.kind) query.set('kind', options.kind);
  if (options.cursor) query.set('cursor', options.cursor);
  if (options.limit) query.set('limit', String(options.limit));
  return getBrowserJson('/api/notifications', query, signal);
}

export function markNotificationRead(id: string): Promise<NotificationReadResponse> {
  return postBrowserJsonAt(
    '/api/notifications/{notification_id}/read',
    `/api/notifications/${encodeURIComponent(id)}/read`,
    {},
  );
}

/**
 * Best-effort mark-as-read before navigating to a notification target.
 * Never blocks navigation longer than `timeoutMs` and swallows network/5xx errors.
 */
export function markNotificationReadBestEffort(
  id: string,
  timeoutMs = READ_BEFORE_NAV_TIMEOUT_MS,
): Promise<NotificationReadResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: NotificationReadResponse | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    markNotificationRead(id).then(
      (res) => finish(res),
      () => finish(null),
    );
  });
}

export function markAllNotificationsRead(): Promise<NotificationReadAllResponse> {
  return postBrowserJsonAt('/api/notifications/read-all', '/api/notifications/read-all', {});
}

export type NotificationsSummaryState =
  | { status: 'idle'; summary: null; error: false }
  | { status: 'loading'; summary: null; error: false }
  | { status: 'ready'; summary: NotificationSummaryResponse; error: boolean }
  | { status: 'error'; summary: null; error: true };

function keepPreviousOnError(
  prev: { accountId: string; state: NotificationsSummaryState } | null,
  accountId: string,
): { accountId: string; state: NotificationsSummaryState } {
  if (prev?.accountId === accountId && prev.state.status === 'ready') {
    return {
      accountId,
      state: { status: 'ready', summary: prev.state.summary, error: true },
    };
  }
  return { accountId, state: { status: 'error', summary: null, error: true } };
}

/**
 * Poll `/api/notifications/summary` for the signed-in learner while the tab is visible.
 * Stops polling when `document.visibilityState === 'hidden'`, re-fetches when returning visible,
 * and never leaks state across account switches.
 */
export function useNotificationsSummary(accountId: string | null): {
  state: NotificationsSummaryState;
  refresh: () => void;
} {
  const [record, setRecord] = useState<{ accountId: string; state: NotificationsSummaryState } | null>(null);
  const [tick, setTick] = useState(0);

  const refresh = useCallback(() => {
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!accountId) return undefined;
    let active = true;
    let controller: AbortController | null = null;
    let timer: number | null = null;

    const load = () => {
      if (!active) return;
      controller?.abort();
      const abort = new AbortController();
      controller = abort;
      fetchNotificationsSummary(abort.signal).then(
        (data) => {
          if (!active || abort.signal.aborted) return;
          const validOverdue = data?.overdue === null || typeof data?.overdue === 'number';
          if (!data || typeof data.enabled !== 'boolean' || !validOverdue) {
            setRecord((prev) => keepPreviousOnError(prev, accountId));
            return;
          }
          setRecord({ accountId, state: { status: 'ready', summary: data, error: false } });
        },
        () => {
          if (!active || abort.signal.aborted) return;
          setRecord((prev) => keepPreviousOnError(prev, accountId));
        },
      );
    };

    const startPolling = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = window.setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          load();
        }
      }, getNotifyPollMs());
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        load();
        startPolling();
      } else if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      load();
      startPolling();
    }
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      active = false;
      controller?.abort();
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [accountId, tick]);

  if (!accountId) return { state: { status: 'idle', summary: null, error: false }, refresh };
  if (record?.accountId !== accountId) return { state: { status: 'loading', summary: null, error: false }, refresh };
  return { state: record.state, refresh };
}
