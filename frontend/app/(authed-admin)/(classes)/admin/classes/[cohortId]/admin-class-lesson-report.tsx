'use client';

import '@/styles/av2/tokens.css';

import {
  formatExcludedSections,
  formatLessonPct,
  formatLessonRatio,
  learnerStateLabel,
  lessonLabelByTag,
} from '@/lib/course-lesson-report-model.mjs';

import styles from './admin-class-lesson-report.module.css';

export type LessonReportErrorKind = 'revision_drift' | 'not_applicable' | 'not_found' | 'network';

export type LessonReportError = {
  kind: LessonReportErrorKind;
  message: string;
};

export type CourseLessonMeta = {
  tag: string;
  label: string;
  total: number;
};

export type CourseLessonClassRow = {
  tag: string;
  correct: number;
  total: number;
  pct: number | null;
  weak: boolean;
  weak_learners: number;
};

export type CourseLessonLearnerCell = {
  tag: string;
  correct: number;
  answered: number;
  total: number;
  pct: number | null;
  weak: boolean;
};

export type CourseLessonLearnerRow = {
  student_id: string;
  name: string | null;
  student_code: string | null;
  state: 'no_account' | 'untouched' | 'in_progress' | 'graded' | 'timed_out' | 'unreadable';
  unreadable: boolean;
  moved_or_archived: boolean;
  score: number | null;
  score_mismatch: boolean;
  reconciled: boolean;
  baseline: 'first_attempt' | null;
  quiz_only: boolean;
  lessons: CourseLessonLearnerCell[];
  weakest: string[];
};

export type CourseLessonReport = {
  assignment: {
    id: string;
    title: string | null;
    completion_mode: string;
    due_at: string | null;
    sealed: boolean;
  };
  bank: {
    id: string;
    code: string | null;
    title: string | null;
    quiz_question_count: number;
  };
  lesson_tags: 'complete' | 'partial' | 'none';
  untagged_count: number;
  tag_sources: { meta: number; skill: number; item_key: number };
  tag_conflicts: number;
  excluded_sections: string[];
  revision_state: 'verified' | 'keys_verified' | 'unknown';
  weak_pct: number;
  lessons: CourseLessonMeta[];
  class: {
    counted: number;
    assigned: number;
    sample_low: boolean;
    lessons: CourseLessonClassRow[];
    weakest: string[];
  };
  learners: CourseLessonLearnerRow[];
  unmatched_answers: number;
  stale: boolean;
  warnings: string[];
};

type Props = {
  loading: boolean;
  error: LessonReportError | null;
  report: CourseLessonReport | null;
  onRetry: () => void;
  onInspectStudent?: (learner: CourseLessonLearnerRow) => void;
};

function WarningIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M8 2L14.5 13.5H1.5L8 2Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M8 6.5V9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8" cy="11.75" r="0.85" fill="currentColor" />
    </svg>
  );
}

function ReportBanners({ report }: { report: CourseLessonReport }) {
  const items: { key: string; kind: 'info' | 'warn'; text: string }[] = [];
  const hasMismatch = report.learners.some((learner) => learner.score_mismatch);
  const hasMultiSection =
    report.excluded_sections.length > 0 || report.learners.some((learner) => !learner.quiz_only);
  const hasFirstAttempt = report.learners.some((learner) => learner.baseline === 'first_attempt');

  if (report.stale) {
    items.push({
      key: 'stale',
      kind: 'warn',
      text: 'Một phần dữ liệu chưa đọc được — tải lại để đối chiếu lại. Dòng lỗi được đánh dấu “Không đọc được”, không ghi thành 0.',
    });
  }
  if (hasMismatch) {
    items.push({
      key: 'score_mismatch',
      kind: 'warn',
      text: 'Có học viên có số liệu theo buổi lệch với điểm đã lưu — hãy tải lại hoặc kiểm tra chi tiết bài làm.',
    });
  }
  if (report.lesson_tags === 'partial') {
    items.push({
      key: 'partial_tags',
      kind: 'warn',
      text: `Còn ${report.untagged_count} câu chưa gắn nhãn buổi nên chưa tính vào bảng theo buổi.`,
    });
  }
  if (report.tag_conflicts > 0) {
    items.push({
      key: 'tag_conflicts',
      kind: 'warn',
      text: `Có ${report.tag_conflicts} câu lệch nhãn buổi giữa các nguồn — đang ưu tiên nhãn chính thức.`,
    });
  }
  if (report.revision_state === 'keys_verified') {
    items.push({
      key: 'keys_verified',
      kind: 'warn',
      text: 'Chỉ đối chiếu được khóa câu hỏi của bộ đề — hãy kiểm tra nếu nội dung câu hỏi vừa được sửa.',
    });
  }
  if (report.revision_state === 'unknown') {
    items.push({
      key: 'revision_unknown',
      kind: 'warn',
      text: 'Chưa xác minh được phiên bản bộ đề tại thời điểm giao bài.',
    });
  }
  if (!report.assignment.sealed) {
    items.push({
      key: 'unsealed',
      kind: 'info',
      text: 'Chưa tới hạn — số liệu còn đổi.',
    });
  }
  if (report.class.sample_low && report.class.counted > 0) {
    items.push({
      key: 'sample_low',
      kind: 'info',
      text: 'Mẫu còn nhỏ — chỉ nên xem như tín hiệu sớm.',
    });
  }
  if (hasMultiSection) {
    const excluded = formatExcludedSections(report.excluded_sections);
    items.push({
      key: 'quiz_only',
      kind: 'info',
      text: excluded
        ? `Chỉ tính phần trắc nghiệm; không gồm phần: ${excluded}.`
        : 'Chỉ tính phần trắc nghiệm trong bài nhiều phần.',
    });
  }
  if (hasFirstAttempt) {
    items.push({
      key: 'baseline',
      kind: 'info',
      text: 'Mốc lần làm đầu, không đối chiếu điểm chính thức',
    });
  }
  if (report.unmatched_answers > 0) {
    items.push({
      key: 'unmatched_answers',
      kind: 'warn',
      text: `Có ${report.unmatched_answers} câu trả lời không khớp danh sách câu hỏi hiện tại.`,
    });
  }

  if (!items.length) return null;

  return (
    <div className={styles.bannerStack}>
      {items.map((item) => (
        <div
          key={item.key}
          className={item.kind === 'warn' ? `${styles.banner} ${styles.bannerWarn}` : styles.banner}
          role={item.kind === 'warn' ? 'alert' : 'note'}
        >
          {item.kind === 'warn' && <WarningIcon className={styles.bannerIcon} />}
          <span>{item.text}</span>
        </div>
      ))}
    </div>
  );
}

function learnerDisplayName(learner: CourseLessonLearnerRow) {
  return learner.name || learner.student_code || 'Học viên';
}

function learnerStateChipClass(learner: CourseLessonLearnerRow) {
  if (learner.unreadable || learner.state === 'unreadable') return styles.weakChip;
  if (learner.state === 'graded' || learner.state === 'timed_out') return styles.okChip;
  return styles.mutedChip;
}

export function AdminClassLessonReport({
  loading,
  error,
  report,
  onRetry,
  onInspectStudent,
}: Props) {
  if (loading) {
    return (
      <div
        id="acs-panel-lessons"
        role="tabpanel"
        aria-labelledby="acs-tab-lessons"
        aria-busy="true"
        className={`av2-root ${styles.root}`}
      >
        <div className={styles.stateBox} role="status">
          <p className={styles.stateTitle}>Đang tổng hợp theo buổi…</p>
          <p className={styles.stateText}>Hệ thống đang đọc kết quả theo từng buổi học.</p>
        </div>
      </div>
    );
  }

  if (error) {
    if (error.kind === 'revision_drift') {
      return (
        <div
          id="acs-panel-lessons"
          role="tabpanel"
          aria-labelledby="acs-tab-lessons"
          className={`av2-root ${styles.root}`}
        >
          <div className={`${styles.stateBox} ${styles.stateBoxError}`} role="alert">
            <p className={styles.stateTitle}>Không hiển thị số liệu theo buổi</p>
            <p className={styles.stateText}>
              Bộ đề đã bị sửa sau khi giao bài nên báo cáo theo buổi không hiển thị số liệu.
            </p>
          </div>
        </div>
      );
    }

    if (error.kind === 'not_applicable') {
      return (
        <div
          id="acs-panel-lessons"
          role="tabpanel"
          aria-labelledby="acs-tab-lessons"
          className={`av2-root ${styles.root}`}
        >
          <div className={styles.stateBox} role="note">
            <p className={styles.stateTitle}>Bài này không có báo cáo theo buổi</p>
          </div>
        </div>
      );
    }

    if (error.kind === 'not_found') {
      return (
        <div
          id="acs-panel-lessons"
          role="tabpanel"
          aria-labelledby="acs-tab-lessons"
          className={`av2-root ${styles.root}`}
        >
          <div className={`${styles.stateBox} ${styles.stateBoxError}`} role="alert">
            <p className={styles.stateTitle}>Không tìm thấy bài giao trong lớp này</p>
          </div>
        </div>
      );
    }

    return (
      <div
        id="acs-panel-lessons"
        role="tabpanel"
        aria-labelledby="acs-tab-lessons"
        className={`av2-root ${styles.root}`}
      >
        <div className={`${styles.stateBox} ${styles.stateBoxError}`} role="alert">
          <p className={styles.stateTitle}>Không đọc được báo cáo theo buổi</p>
          <p className={styles.stateText}>{error.message}</p>
          <button className={styles.retryBtn} type="button" onClick={onRetry}>
            Thử lại
          </button>
        </div>
      </div>
    );
  }

  if (!report) return null;

  if (report.class.counted === 0) {
    return (
      <div
        id="acs-panel-lessons"
        role="tabpanel"
        aria-labelledby="acs-tab-lessons"
        className={`av2-root ${styles.root}`}
      >
        <ReportBanners report={report} />
        <div className={styles.stateBox} role="status">
          <p className={styles.stateTitle}>
            Chưa có học viên nào chốt bài — số liệu theo buổi sẽ hiện khi có bài đã chốt.
          </p>
          <p className={styles.stateText}>
            {report.class.counted}/{report.class.assigned} học viên đã chốt bài.
          </p>
        </div>
        {report.learners.length > 0 && (
          <section className={styles.section} aria-labelledby="aclr-empty-learners-heading">
            <div className={styles.sectionHead}>
              <h3 id="aclr-empty-learners-heading" className={styles.sectionTitle}>
                Trạng thái học viên
              </h3>
            </div>
            <ul className={styles.emptyList}>
              {report.learners.map((learner) => {
                const name = learnerDisplayName(learner);
                const canInspect =
                  Boolean(onInspectStudent) && !learner.unreadable && learner.state !== 'no_account';
                return (
                  <li key={learner.student_id} className={styles.emptyItem}>
                    <div className={styles.emptyIdentity}>
                      {canInspect ? (
                        <button
                          type="button"
                          className={styles.learnerButton}
                          data-lesson-learner={learner.student_id}
                          onClick={() => onInspectStudent?.(learner)}
                        >
                          {name}
                        </button>
                      ) : (
                        <span
                          className={styles.learnerName}
                          data-lesson-learner={learner.student_id}
                        >
                          {name}
                        </span>
                      )}
                      {learner.student_code && (
                        <span className={styles.learnerCode}>{learner.student_code}</span>
                      )}
                      {learner.moved_or_archived && (
                        <span className={styles.learnerNote}>Đã rời lớp / lưu trữ</span>
                      )}
                    </div>
                    <div className={styles.emptyTags}>
                      <span className={learnerStateChipClass(learner)}>
                        {(learner.unreadable || learner.state === 'unreadable') && <WarningIcon />}
                        {learnerStateLabel(learner.state, learner.unreadable)}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    );
  }

  const classByTag = new Map(report.class.lessons.map((row) => [row.tag, row]));
  const weakestLabels = report.class.weakest
    .slice(0, 3)
    .map((tag) => lessonLabelByTag(report.lessons, tag));

  return (
    <div
      id="acs-panel-lessons"
      role="tabpanel"
      aria-labelledby="acs-tab-lessons"
      className={`av2-root ${styles.root}`}
    >
      <ReportBanners report={report} />

      <div className={styles.summary}>
        <p className={styles.summaryCount}>
          <strong>
            {report.class.counted}/{report.class.assigned}
          </strong>{' '}
          học viên đã chốt bài được tính vào số liệu theo buổi (ngưỡng yếu dưới {report.weak_pct}%).
        </p>
        <p className={styles.weakestLine}>
          <span className={styles.weakestLabel}>3 buổi yếu nhất:</span>
          {weakestLabels.length > 0 ? (
            weakestLabels.map((label, idx) => (
              <span key={`${report.class.weakest[idx]}-${idx}`} className={styles.weakChip}>
                <WarningIcon />
                {label}
              </span>
            ))
          ) : (
            <span className={styles.mutedChip}>Chưa có buổi yếu nổi bật</span>
          )}
        </p>
      </div>

      <section className={styles.section} aria-labelledby="aclr-class-heading">
        <div className={styles.sectionHead}>
          <h3 id="aclr-class-heading" className={styles.sectionTitle}>
            Tổng hợp cả lớp theo buổi
          </h3>
          <p className={styles.sectionNote}>
            Số liệu lấy trực tiếp từ bài đã chốt (mỗi học viên chỉ tính một lần).
          </p>
        </div>
        <div
          className={styles.scrollRegion}
          tabIndex={0}
          role="region"
          aria-label="Bảng tổng hợp cả lớp theo buổi"
        >
          <table className={styles.table}>
            <caption className={styles.caption}>
              Kết quả trắc nghiệm cả lớp theo từng buổi học (B01…Bnn).
            </caption>
            <thead>
              <tr>
                <th scope="col">Buổi</th>
                <th scope="col" className={styles.numCell}>
                  Đúng / tổng
                </th>
                <th scope="col" className={styles.numCell}>
                  Tỷ lệ đúng
                </th>
                <th scope="col" className={styles.numCell}>
                  Học viên yếu
                </th>
                <th scope="col">Trạng thái</th>
              </tr>
            </thead>
            <tbody>
              {report.lessons.map((lesson) => {
                const row = classByTag.get(lesson.tag);
                return (
                  <tr key={lesson.tag}>
                    <th scope="row">{lesson.label}</th>
                    <td className={styles.numCell}>
                      {row ? formatLessonRatio(row.correct, row.total) : '—'}
                    </td>
                    <td className={styles.numCell}>
                      {row ? formatLessonPct(row.pct) : '—'}
                    </td>
                    <td className={styles.numCell}>
                      {row ? row.weak_learners : '—'}
                    </td>
                    <td>
                      {row?.weak ? (
                        <span className={styles.weakChip}>
                          <WarningIcon />
                          Cần ôn
                        </span>
                      ) : row && row.pct != null ? (
                        <span className={styles.okChip}>Đạt ngưỡng</span>
                      ) : (
                        <span className={styles.mutedChip}>Chưa có dữ liệu</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="aclr-matrix-heading">
        <div className={styles.sectionHead}>
          <h3 id="aclr-matrix-heading" className={styles.sectionTitle}>
            Chi tiết từng học viên theo buổi
          </h3>
          <p className={styles.sectionNote}>
            Cuộn ngang trong bảng để xem đầy đủ các buổi.
          </p>
        </div>
        <div
          className={styles.scrollRegion}
          tabIndex={0}
          role="region"
          aria-label="Bảng học viên theo buổi"
        >
          <table className={styles.table}>
            <caption className={styles.caption}>
              Ma trận kết quả học viên × buổi học và tối đa 3 buổi yếu nhất của mỗi học viên.
            </caption>
            <thead>
              <tr>
                <th scope="col" className={styles.stickyCol}>
                  Học viên
                </th>
                {report.lessons.map((lesson) => (
                  <th key={lesson.tag} scope="col" className={styles.numCell}>
                    {lesson.label}
                  </th>
                ))}
                <th scope="col">Buổi yếu nhất</th>
              </tr>
            </thead>
            <tbody>
              {report.learners.map((learner) => {
                const name = learnerDisplayName(learner);
                const isUnreadable = learner.unreadable || learner.state === 'unreadable';
                const canInspect =
                  Boolean(onInspectStudent) && !isUnreadable && learner.state !== 'no_account';
                const cellsByTag = new Map(learner.lessons.map((cell) => [cell.tag, cell]));
                const learnerWeakest = learner.weakest
                  .slice(0, 3)
                  .map((tag) => lessonLabelByTag(report.lessons, tag));

                return (
                  <tr key={learner.student_id}>
                    <th scope="row" className={styles.stickyCol}>
                      {canInspect ? (
                        <button
                          type="button"
                          className={styles.learnerButton}
                          data-lesson-learner={learner.student_id}
                          onClick={() => onInspectStudent?.(learner)}
                        >
                          {name}
                        </button>
                      ) : (
                        <span
                          className={styles.learnerName}
                          data-lesson-learner={learner.student_id}
                        >
                          {name}
                        </span>
                      )}
                      <div className={styles.learnerMeta}>
                        {learner.student_code && (
                          <span className={styles.learnerCode}>{learner.student_code}</span>
                        )}
                        <span className={learnerStateChipClass(learner)}>
                          {isUnreadable && <WarningIcon />}
                          {learnerStateLabel(learner.state, learner.unreadable)}
                        </span>
                        {learner.moved_or_archived && (
                          <span className={styles.learnerNote}>Đã rời lớp / lưu trữ</span>
                        )}
                        {learner.baseline === 'first_attempt' && (
                          <span className={styles.learnerNote}>
                            Mốc lần làm đầu, không đối chiếu điểm chính thức
                          </span>
                        )}
                      </div>
                    </th>
                    {report.lessons.map((lesson) => {
                      if (isUnreadable) {
                        return (
                          <td key={lesson.tag} className={styles.numCell}>
                            <span className={styles.unreadableCell}>Không đọc được</span>
                          </td>
                        );
                      }
                      const cell = cellsByTag.get(lesson.tag);
                      if (!cell || cell.total <= 0) {
                        return (
                          <td key={lesson.tag} className={styles.numCell}>
                            —
                          </td>
                        );
                      }
                      return (
                        <td
                          key={lesson.tag}
                          className={cell.weak ? `${styles.numCell} ${styles.cellWeak}` : styles.numCell}
                        >
                          <div className={styles.cellValue}>
                            <span className={styles.cellRatio}>
                              {formatLessonRatio(cell.correct, cell.total)}
                            </span>
                            <span className={styles.cellPct}>{formatLessonPct(cell.pct)}</span>
                            {cell.weak && (
                              <span className={styles.weakChip}>
                                <WarningIcon />
                                Cần ôn
                              </span>
                            )}
                          </div>
                        </td>
                      );
                    })}
                    <td>
                      {isUnreadable ? (
                        <span className={styles.unreadableCell}>Không đọc được</span>
                      ) : learnerWeakest.length > 0 ? (
                        <span className={styles.rowWeakHeader}>
                          {learnerWeakest.join(', ')}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
