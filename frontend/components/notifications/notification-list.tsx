'use client';

// Shared notification row list used by both NotificationDrawer and /notifications page.
import { Icon } from '@/components/ui/icon/icon';
import type { NotificationItem } from '@/lib/notifications-client';
import { formatNotificationTime } from '@/lib/notification-target-model.mjs';
import { cx } from '@/components/ui/cx';

import styles from './notifications.module.css';

export type NotificationListProps = {
  items: NotificationItem[];
  onSelect: (item: NotificationItem) => void;
  busyId?: string | null;
};

export function NotificationList({ items, onSelect, busyId = null }: NotificationListProps) {
  if (!items.length) {
    return (
      <div className={styles.emptyState}>
        <p>Bạn chưa có thông báo nào.</p>
      </div>
    );
  }
  return (
    <ul className={styles.list}>
      {items.map((item) => {
        const unread = !item.read_at;
        const warning = item.severity === 'warning';
        const timeLabel = formatNotificationTime(item.last_event_at);
        return (
          <li key={item.id} className={styles.itemRow}>
            <button
              type="button"
              className={cx(styles.itemButton, unread ? styles.itemUnread : styles.itemRead)}
              disabled={busyId === item.id}
              onClick={() => onSelect(item)}
            >
              <div className={styles.itemTop}>
                <span className={styles.itemTitle}>{item.title}</span>
                {unread ? <span className={styles.unreadDot} aria-hidden="true" /> : null}
              </div>
              {item.body ? <p className={styles.itemBody}>{item.body}</p> : null}
              <div className={styles.itemMetaRow}>
                {unread ? <span>Chưa đọc</span> : <span>Đã đọc</span>}
                {warning ? (
                  <span className={styles.warningPill}>
                    <Icon name="warning" size={16} />
                    Cảnh báo
                  </span>
                ) : null}
                {item.event_count > 1 ? (
                  <span className={styles.countPill}>{item.event_count} mục</span>
                ) : null}
                {timeLabel ? <span>{timeLabel}</span> : null}
                {item.action_label ? <span className={styles.itemAction}>{item.action_label}</span> : null}
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
