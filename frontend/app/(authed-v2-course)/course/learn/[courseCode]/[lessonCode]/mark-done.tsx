'use client';

// The "Đánh dấu…" button of a lesson and, at the same place, what became of the press.
import { Button, type ButtonSize, type ButtonVariant } from '@/components/ui/button';

import styles from './mark-done.module.css';
import type { MarkState } from './use-mark-done';

const MESSAGE: Partial<Record<MarkState, string>> = {
  waiting: 'Chưa lưu được. Bạn cứ học tiếp, hệ thống tự lưu lại khi có mạng.',
  stale: 'Bài này vừa được cập nhật. Bạn tải lại trang để học tiếp.',
  failed: 'Chưa lưu được. Bạn bấm nút để thử lại.',
};

export function MarkDone({ label, variant, size, centered = false, done, state, onPress }: {
  label: string;
  variant: ButtonVariant;
  size?: ButtonSize;
  /** Inside the dark "Video chưa sẵn sàng" area. */
  centered?: boolean;
  done: boolean;
  state: MarkState;
  onPress: () => void;
}) {
  const message = done ? null : MESSAGE[state];
  return (
    <div className={`${styles.block} ${centered ? styles.centered : ''}`}>
      {done ? null : (
        <Button
          variant={variant}
          size={size}
          loading={state === 'saving' || state === 'waiting'}
          loadingLabel="Đang lưu…"
          onClick={onPress}
        >
          {label}
        </Button>
      )}
      {/* Always in the page, so a screen reader hears the text when it arrives. */}
      <div role="status">
        {done ? <p className={styles.done}>Đã hoàn thành</p> : null}
        {message ? <p className={styles.message}>{message}</p> : null}
      </div>
    </div>
  );
}
