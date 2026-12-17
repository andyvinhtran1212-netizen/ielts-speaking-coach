'use client';

// PHONEGATE-0081 FR-052: non-blocking notice shown when an active full test
// shrinks below the configured minimum viewport width; never stops or covers the test.
import { DEFAULT_FULL_TEST_MIN_VIEWPORT_PX, fullTestMinViewportPx } from '@/lib/full-test-device-gate.mjs';

import { Notice } from '../ui/notice';
import styles from './full-test-narrow-notice.module.css';

export interface FullTestNarrowNoticeProps {
  minWidth?: number;
  open?: boolean;
}

export function FullTestNarrowNotice({
  minWidth = DEFAULT_FULL_TEST_MIN_VIEWPORT_PX,
  open = true,
}: FullTestNarrowNoticeProps) {
  if (!open) return null;
  const min = fullTestMinViewportPx({ fullTestMinViewportPx: minWidth });
  return (
    <div className={styles.strip} lang="en">
      <Notice kind="warning" lang="en" live="status">
        Your screen is now narrower than {min} pixels. Your test continues and the timer keeps running. Rotate your device or widen the window to see the full layout.
      </Notice>
    </div>
  );
}
