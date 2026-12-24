import { cx } from '@/components/ui/cx';

import styles from './mock-workflow.module.css';
export const MOCK_WORKFLOW_STEPS = [
  ['01', 'Soạn đề', 'Nội dung & thời lượng', 'manage'],
  ['02', 'Giao đề', 'Phát hành & gán lớp', 'manage'],
  ['03', 'Phòng trực tiếp', 'Mở phần & theo dõi', 'live'],
  ['04', 'Thu bài', 'Quét thu & đối chiếu', 'live'],
  ['05', 'Chấm nháp', 'Nhận hồ sơ & chốt band', 'review'],
  ['06', 'Trả kết quả', 'Công bố kết quả đã duyệt', 'review'],
] as const;

export type MockWorkflowOwner = (typeof MOCK_WORKFLOW_STEPS)[number][3];

export function MockWorkflow({ current }: { current: MockWorkflowOwner | 'writing' }) {
  return (
    <nav className={cx('aop-workflow', styles.steps)} aria-label="Quy trình vận hành đề thi">
      {MOCK_WORKFLOW_STEPS.map(([number, label, description, owner]) => (
        <div className={cx('aop-workflow__step', styles.step, current === owner && 'is-current', current === owner && styles.current)} key={number}>
          <b>{number}</b>
          <span>
            <strong>{label}</strong>
            <small>{description}</small>
          </span>
        </div>
      ))}
    </nav>
  );
}
