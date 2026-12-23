import { cx } from '@/components/ui/cx';

import styles from './exam-workflow-steps.module.css';

type Stage = 'manage' | 'live' | 'review';

const STEPS: Array<[string, string, Stage]> = [
  ['01', 'Soạn đề', 'manage'],
  ['02', 'Giao đề', 'manage'],
  ['03', 'Phòng trực tiếp', 'live'],
  ['04', 'Thu bài', 'live'],
  ['05', 'Chấm nháp', 'review'],
  ['06', 'Trả kết quả', 'review'],
];

const NOTES: Record<string, string> = {
  '01': 'Nội dung & thời lượng',
  '02': 'Phát hành & gán lớp',
  '03': 'Mở phần & theo dõi',
  '04': 'Thu bài & đối chiếu',
  '05': 'Nhận hồ sơ & chốt band',
  '06': 'Công bố kết quả chuẩn',
};

/** The six steps of running an exam, shared by the v2 exam pages (item 679). `notes` keeps a page's own wording. */
export function ExamWorkflowSteps({ stage, notes }: { stage: string; notes?: Partial<Record<string, string>> }) {
  return (
    <nav className={styles.steps} aria-label="Quy trình vận hành đề thi">
      {STEPS.map(([number, label, owner]) => (
        <div className={cx(styles.step, stage === owner && styles.current)} key={number}>
          <b>{number}</b>
          <span><strong>{label}</strong><small>{notes?.[number] ?? NOTES[number]}</small></span>
        </div>
      ))}
    </nav>
  );
}
