// PUBLICSITE-0059 FR-016 (G05-T15; TrangLoi màn 6): shown when learner writes
// are paused for maintenance. Says what still works (reading) and offers one
// retry; it never shows an HTTP code.
import { Button } from './button';
import { PageState } from './page-state';
import styles from './access-denied.module.css';

export function MaintenanceScreen({ onRetry }: { onRetry: () => void }) {
  return (
    <PageState
      kind="error"
      label="Bảo trì"
      title="Aver Learning đang bảo trì"
      body="Trong lúc này chưa lưu được bài làm mới. Bạn vẫn đọc được Thư viện, ngữ pháp và từ vựng. Thử lại sau ít phút."
      action={(
        <div className={styles.actions}>
          <Button variant="primary" onClick={onRetry}>Thử lại</Button>
          <Button href="/library" variant="secondary">Mở Thư viện</Button>
        </div>
      )}
    />
  );
}
