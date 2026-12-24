'use client';

// SachBaiTap: everything before an attempt exists — opening, failed, locked,
// and the start step (an attempt starts only when the learner presses it).
import { Button, Notice, PageState } from '@/components/ui';
import type { Player } from '@/lib/exercise-book/contract';
import { learnerReadinessText } from '@/lib/exercise-book/model';

import type { RunnerPhase } from './exercise-book-runner';
import { BackToListV2, ErrorV2, LoadingV2 } from './exercise-book-states-v2';
import styles from './exercise-book-v2.module.css';

export const OPENING_TEXT = 'Đang mở bài…';

export function BeforeAttemptV2({ phase, onRetry, onStart }: {
  phase: Exclude<RunnerPhase, { kind: 'working' }>;
  onRetry: () => void;
  onStart: (player: Player) => void;
}) {
  if (phase.kind === 'loading') return <LoadingV2 title="Đang mở bài tập" />;
  if (phase.kind === 'error') return <ErrorV2 title="Không mở được bài tập" body={phase.text} onRetry={onRetry}><BackToListV2 /></ErrorV2>;
  if (phase.kind === 'locked') {
    return (
      <PageState kind="locked" label="Chưa mở" headingLevel={1} title="Bài tập chưa mở"
        body={`${learnerReadinessText(phase.reasons)}. Bài này không tính vào số bài phải nộp.`} action={<BackToListV2 />} />
    );
  }
  const busy = phase.text === OPENING_TEXT;
  return (
    <>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Sách bài tập · tự đối chiếu, không chấm điểm</p>
        <h1 className={styles.title}>{phase.player.activity.title}</h1>
        <p className={styles.subtitle}>{phase.player.activity.items.length} câu · không giới hạn số lần nghe · không có đồng hồ</p>
      </header>
      <p className={styles.instruction}>Câu trả lời tự lưu trong lúc làm. Nộp xong bạn mới thấy đáp án tham chiếu và giải thích.</p>
      {phase.text && !busy ? <Notice kind="error" title="Chưa mở được bài.">{phase.text}</Notice> : null}
      <div className={styles.actionRow}>
        <Button loading={busy} loadingLabel={OPENING_TEXT} onClick={() => onStart(phase.player)}>Bắt đầu làm bài</Button>
        <BackToListV2 />
      </div>
    </>
  );
}
