'use client';

// EXAMROOM-0066 FR-013: autosave state in words on the top bar.
import { saveStatusText } from '@/lib/exam-room/submit-guard.mjs';

import { Icon } from '../ui/icon/icon';
import { FocusStatus } from '../ui/shell/focus-shell';
import styles from './exam-room.module.css';
import type { ExamRoomSaveStatus } from './types';
import type { ExamRoomStrings } from './strings';

export function SaveStatus({ status, strings }: { status: ExamRoomSaveStatus; strings: ExamRoomStrings }) {
  const view = saveStatusText(status, strings);
  const onRetry = status.state === 'failed' ? status.onRetry : undefined;
  return (
    <span className={styles.saveStatus} role="status" aria-live="polite" data-tone={view.tone}>
      {view.tone === 'warning' ? <Icon name="warning" size={16} className={styles.saveIcon} /> : null}
      {view.text ? <FocusStatus>{view.text}</FocusStatus> : null}
      {view.retry && onRetry ? (
        <button type="button" className={styles.textButton} onClick={() => onRetry()}>{view.retry}</button>
      ) : null}
    </span>
  );
}
