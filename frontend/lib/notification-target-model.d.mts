export type NotificationTargetInput = {
  type?: string | null;
  id?: string | null;
} | null | undefined;

export function notificationTargetHref(target: NotificationTargetInput): string;
export function formatBadgeCount(unread: number | null | undefined): string | null;
export function formatNotificationTime(iso: string | null | undefined, now?: Date): string;
export const NOTIFICATION_FILTERS: readonly Readonly<{ kind: string; label: string }>[];
