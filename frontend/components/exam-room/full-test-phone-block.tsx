'use client';

// PHONEGATE-0081 FR-050/FR-056: English full-test phone block screen with
// a single Vietnamese line (`lang="vi"`, configurable via `viNote` for G08 reuse).
import { DEFAULT_FULL_TEST_MIN_VIEWPORT_PX, fullTestMinViewportPx } from '@/lib/full-test-device-gate.mjs';
import { DESKTOP_ZOOM_NOTE_VI, useFinePointer } from '@/lib/use-fine-pointer';
import { useReportFullTestPhoneBlocked } from '@/lib/use-full-test-gate';

import { Button } from '../ui/button';
import { Notice } from '../ui/notice';
import styles from './full-test-phone-block.module.css';

export interface FullTestPhoneBlockProps {
  minWidth?: number;
  alreadyRunning?: boolean;
  backHref?: string;
  backLabel?: string;
  practiceHref?: string;
  practiceLabel?: string;
  viNote?: string;
  surface?: string;
  viewportWidth?: number | null;
  /** Set when the screen cannot be sure that nothing has started: asks again. */
  onRetry?: () => void;
  /** False when that could not be read: the screen then says nothing about it. */
  startKnown?: boolean;
}

export function FullTestPhoneBlock({
  minWidth = DEFAULT_FULL_TEST_MIN_VIEWPORT_PX,
  alreadyRunning = false,
  backHref = '/tests',
  backLabel = 'Back to Mock tests',
  practiceHref = '/practice',
  practiceLabel = 'Go to section practice',
  viNote,
  surface,
  viewportWidth,
  onRetry,
  startKnown = true,
}: FullTestPhoneBlockProps) {
  useReportFullTestPhoneBlocked(Boolean(surface), surface, viewportWidth);

  const finePointer = useFinePointer();
  const min = fullTestMinViewportPx({ fullTestMinViewportPx: minWidth });
  const statusDetail = alreadyRunning
    ? 'This exam is already running. Open it on a computer or tablet now.'
    : startKnown ? 'Nothing has started and no AI credits were used.' : '';
  const resolvedViNote =
    viNote ??
    `Bài thi đầy đủ cần màn hình rộng từ ${min} điểm ảnh: máy tính hoặc máy tính bảng. Máy tính bảng thì xoay ngang. Mini test và luyện từng phần vẫn làm được trên điện thoại.${finePointer ? ` ${DESKTOP_ZOOM_NOTE_VI}` : ''}`;

  return (
    <section className={styles.block} lang="en" aria-label="Full tests cannot be taken on a phone">
      <Notice
        kind="warning"
        lang="en"
        live="none"
        className={styles.notice}
        title="Full tests cannot be taken on a phone"
      >
        <span>
          This test needs a screen at least {min} pixels wide: a computer or a tablet. On a tablet, turn it sideways. Open it there to start. {statusDetail}
          {finePointer ? ' On a computer? Set the browser zoom to 100% (Ctrl or Command + 0) or make the window wider.' : null}
        </span>
      </Notice>

      <div className={styles.actions}>
        <Button href={backHref} variant="primary">
          {backLabel}
        </Button>
        {onRetry ? <Button onClick={onRetry} variant="secondary">Try again</Button> : null}
      </div>

      <div className={styles.practice}>
        <h2 className={styles.practiceHeading}>Practise on this phone instead</h2>
        <div className={styles.actions}>
          <Button href={practiceHref} variant="secondary">
            {practiceLabel}
          </Button>
        </div>
      </div>

      <p lang="vi" className={styles.viNote}>
        {resolvedViNote}
      </p>
    </section>
  );
}
