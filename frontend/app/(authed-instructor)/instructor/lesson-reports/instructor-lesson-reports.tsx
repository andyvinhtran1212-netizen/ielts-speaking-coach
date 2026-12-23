'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { ThemeToggleButton } from '@/components/theme-toggle-button';
import { getAuthorizationIdentity } from '@/lib/auth-api';
import { useAuth } from '@/lib/auth/auth-provider';
import { instructorApiPath, normalizeInstructorProfile } from '@/lib/instructor-dashboard-model.mjs';
import styles from './instructor-lesson-reports.module.css';
import {
  classifyLessonReportError,
  formatLessonPct,
  isWeakPct,
  learnerStateLabel,
  lessonLabel,
  normalizeLessonReportAssignments,
} from './instructor-lesson-reports-model.mjs';

interface AssignmentItem {
  cohortId: string;
  cohortName: string;
  assignmentId: string;
  title: string;
  completionMode: string;
  dueAt: string | null;
}

interface LessonMeta {
  tag: string;
  label: string;
  total: number;
}

interface ClassLessonRow {
  tag: string;
  correct: number;
  total: number;
  pct: number | null;
  weak: boolean;
  weak_learners: number;
}

interface LearnerCell {
  tag: string;
  correct: number;
  answered: number;
  total: number;
  pct: number | null;
  weak: boolean;
}

interface LearnerRow {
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
  lessons: LearnerCell[];
  weakest: string[];
}

interface LessonReportPayload {
  assignment: { id: string; title: string | null; completion_mode: string; due_at: string | null; sealed: boolean };
  bank: { id: string; code: string | null; title: string | null; quiz_question_count: number };
  lesson_tags: 'complete' | 'partial' | 'none';
  untagged_count: number;
  tag_conflicts: number;
  excluded_sections: string[];
  revision_state: 'verified' | 'keys_verified' | 'unknown';
  weak_pct: number;
  lessons: LessonMeta[];
  class: {
    counted: number;
    assigned: number;
    sample_low: boolean;
    lessons: ClassLessonRow[];
    weakest: string[];
  };
  learners: LearnerRow[];
  unmatched_answers: number;
  stale: boolean;
  warnings: string[];
}

type ErrorState = ReturnType<typeof classifyLessonReportError>;

function apiGet<T>(path: string): Promise<T> {
  if (!window.api?.get) return Promise.reject(new Error('Không kết nối được máy chủ.'));
  return window.api.get<T>(path);
}

export function InstructorLessonReports() {
  const { user, status } = useAuth();
  const [phase, setPhase] = useState<'loading' | 'denied' | 'ready' | 'error'>('loading');
  const [asInstructor, setAsInstructor] = useState('');
  const [items, setItems] = useState<AssignmentItem[]>([]);
  const [listError, setListError] = useState<string>('');
  const [selected, setSelected] = useState<AssignmentItem | null>(null);
  const [report, setReport] = useState<LessonReportPayload | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState<ErrorState | null>(null);
  const seqRef = useRef(0);

  const dashboardHref = asInstructor ? `/instructor?as_instructor=${encodeURIComponent(asInstructor)}` : '/instructor';

  const loadReport = useCallback(async (item: AssignmentItem, target = asInstructor) => {
    const seq = ++seqRef.current;
    setSelected(item);
    setReport(null);
    setReportError(null);
    setReportLoading(true);
    try {
      const path = `/instructor/cohorts/${encodeURIComponent(item.cohortId)}/assignments/${encodeURIComponent(item.assignmentId)}/lesson-report`;
      const raw = await apiGet<LessonReportPayload>(instructorApiPath(path, target));
      if (seq !== seqRef.current) return;
      setReport(raw);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setReportError(classifyLessonReportError(err));
    } finally {
      if (seq === seqRef.current) setReportLoading(false);
    }
  }, [asInstructor]);

  const loadList = useCallback(async (target = asInstructor) => {
    setListError('');
    try {
      const raw = await apiGet<unknown>(instructorApiPath('/instructor/lesson-reports', target));
      const normalized = normalizeLessonReportAssignments(raw);
      setItems(normalized);
      if (normalized.length > 0) {
        void loadReport(normalized[0], target);
      } else {
        setSelected(null);
        setReport(null);
        setReportError(null);
      }
    } catch (err) {
      setListError(classifyLessonReportError(err).message);
    }
  }, [asInstructor, loadReport]);

  useEffect(() => {
    let cancelled = false;
    if (status === 'signed-out') {
      setPhase('denied');
      return;
    }
    if (status !== 'signed-in' || !user) return;
    const target = new URLSearchParams(window.location.search).get('as_instructor')?.trim() || '';
    setAsInstructor(target);

    void (async () => {
      try {
        const identity = await getAuthorizationIdentity();
        const profile = normalizeInstructorProfile(identity);
        if (cancelled) return;
        if (!profile || (profile.role !== 'instructor' && profile.role !== 'admin')) {
          setPhase('denied');
          return;
        }
        setPhase('ready');
        await loadList(target);
      } catch {
        if (!cancelled) setPhase('error');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [loadList, status, user]);

  if (phase === 'loading') {
    return (
      <main className="ins-state" aria-busy="true">
        <strong>Đang tải kết quả theo buổi…</strong>
      </main>
    );
  }
  if (phase === 'denied') {
    return (
      <main className="ins-state" role="alert">
        <strong>Bạn không có quyền truy cập trang giảng viên.</strong>
        <a href="/home">Quay lại trang học</a>
      </main>
    );
  }
  if (phase === 'error') {
    return (
      <main className="ins-state is-error" role="alert">
        <strong>Không mở được báo cáo theo buổi.</strong>
        <button type="button" onClick={() => window.location.reload()}>Tải lại</button>
      </main>
    );
  }

  const weakestSummary = report?.class.weakest?.map((tag) => lessonLabel(tag, report.lessons)).join(', ') || '';
  const hasMasteryBaseline = Boolean(report?.learners.some((row) => row.baseline === 'first_attempt'));

  return (
    <>
      <header className="ins-top">
        <a href="/home" className="ins-brand">Aver<span>.</span>Learning</a>
        <span className="ins-role">Giảng viên</span>
        <div className="ins-top__actions">
          <a href={dashboardHref}>← Bảng giảng viên</a>
          <button type="button" onClick={() => void loadList()}>Làm mới</button>
          <ThemeToggleButton />
        </div>
      </header>

      <main className={`ins-main ${styles.page}`}>
        {asInstructor && (
          <aside className={`${styles.banner} ${styles.bannerWarning}`}>
            <span>Đang xem như giảng viên <code>{asInstructor}</code>. Mỗi request được backend ghi audit.</span>
          </aside>
        )}

        <div className={styles.headingRow}>
          <div>
            <p className={styles.eyebrow}>Chỉ đọc · Lớp phụ trách</p>
            <h1 className={styles.title}>Kết quả theo buổi</h1>
            <p className={styles.subtitle}>Tổng hợp theo nhãn buổi của bộ đề khoá học. Không hiển thị câu hỏi hay đáp án từng câu.</p>
          </div>
        </div>

        <section className={styles.pickerCard} aria-label="Danh sách bài kiểm tra khoá">
          {listError ? (
            <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
              <span>{listError}</span>
              <button type="button" className={styles.retryButton} onClick={() => void loadList()}>Thử lại</button>
            </div>
          ) : items.length === 0 ? (
            <p className={styles.emptyState}>Lớp của thầy/cô chưa có bài theo buổi nào có nhãn buổi.</p>
          ) : (
            <ul className={styles.pickerList}>
              {items.map((item) => {
                const active = selected?.assignmentId === item.assignmentId && selected?.cohortId === item.cohortId;
                return (
                  <li key={`${item.cohortId}:${item.assignmentId}`}>
                    <button
                      type="button"
                      className={`${styles.pickerButton} ${active ? styles.pickerButtonActive : ''}`}
                      aria-pressed={active}
                      onClick={() => void loadReport(item)}
                    >
                      <strong>{item.title}</strong>
                      <span className={styles.pickerMeta}>{item.cohortName}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {selected && (
          <section className={styles.reportCard} aria-live="polite" aria-busy={reportLoading}>
            {reportLoading && (
              <p className={styles.emptyState}>Đang tổng hợp theo buổi…</p>
            )}

            {!reportLoading && reportError && (
              <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert">
                <span>{reportError.message}</span>
                {reportError.kind !== 'drift' && reportError.kind !== 'not_found' && reportError.kind !== 'not_applicable' && (
                  <button
                    type="button"
                    className={styles.retryButton}
                    onClick={() => void loadReport(selected)}
                  >
                    Thử lại
                  </button>
                )}
              </div>
            )}

            {!reportLoading && !reportError && report && report.lesson_tags === 'none' && (
              <p className={styles.emptyState}>Lớp của thầy/cô chưa có bài theo buổi nào có nhãn buổi.</p>
            )}

            {!reportLoading && !reportError && report && report.lesson_tags !== 'none' && (
              <div className={styles.page}>
                <div className={styles.bannerStack}>
                  {report.stale && (
                    <div className={`${styles.banner} ${styles.bannerWarning}`} role="alert">
                      <span>Một phần dữ liệu chưa đọc được — tải lại</span>
                      <button
                        type="button"
                        className={styles.retryButton}
                        onClick={() => void loadReport(selected)}
                      >
                        Thử lại
                      </button>
                    </div>
                  )}
                  {!report.assignment.sealed && (
                    <div className={styles.banner}>
                      <span>Chưa tới hạn — số liệu còn đổi</span>
                    </div>
                  )}
                  {report.class.sample_low && (
                    <div className={styles.banner}>
                      <span>Mẫu còn ít (dưới 3 học viên đã chốt).</span>
                    </div>
                  )}
                  {report.lesson_tags === 'partial' && (
                    <div className={`${styles.banner} ${styles.bannerWarning}`}>
                      <span>Có {report.untagged_count} câu chưa gắn nhãn buổi.</span>
                    </div>
                  )}
                  {report.tag_conflicts > 0 && (
                    <div className={`${styles.banner} ${styles.bannerWarning}`}>
                      <span>Có {report.tag_conflicts} câu lệch nhãn giữa các nguồn (ưu tiên theo meta → skill → item_key).</span>
                    </div>
                  )}
                  {hasMasteryBaseline && (
                    <div className={styles.banner}>
                      <span>Mốc lần làm đầu, không đối chiếu điểm chính thức</span>
                    </div>
                  )}
                  {report.excluded_sections.length > 0 && (
                    <div className={styles.banner}>
                      <span>Không tính phần: {report.excluded_sections.join(', ')}.</span>
                    </div>
                  )}
                  {report.warnings.map((warning, idx) => (
                    <div key={`${idx}-${warning}`} className={`${styles.banner} ${styles.bannerWarning}`}>
                      <span>{warning}</span>
                    </div>
                  ))}
                </div>

                <div className={styles.summaryStrip}>
                  <span><strong>{report.class.counted}/{report.class.assigned}</strong> học viên đã chốt</span>
                  {weakestSummary && (
                    <span>3 buổi yếu nhất: <strong>{weakestSummary}</strong></span>
                  )}
                </div>

                {report.class.counted === 0 ? (
                  <p className={styles.emptyState}>Chưa có học viên nào chốt bài — số liệu theo buổi sẽ hiện khi có bài đã chốt.</p>
                ) : (
                  <div className={styles.tableRegion} tabIndex={0} aria-label="Bảng kết quả theo buổi của cả lớp">
                    <table className={styles.table}>
                      <caption>Tổng hợp cả lớp theo từng buổi (dưới {report.weak_pct}% đánh dấu Cần ôn)</caption>
                      <thead>
                        <tr>
                          <th scope="col">Buổi</th>
                          <th scope="col">Đúng / Tổng</th>
                          <th scope="col">Tỷ lệ</th>
                          <th scope="col">Số em yếu</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.class.lessons.map((row) => {
                          const weak = row.weak || isWeakPct(row.pct);
                          return (
                            <tr key={row.tag} className={weak ? styles.weakCell : undefined}>
                              <th scope="row">
                                {lessonLabel(row.tag, report.lessons)}
                                {weak && <span className={styles.weakBadge}>Cần ôn</span>}
                              </th>
                              <td>{row.correct}/{row.total}</td>
                              <td>{formatLessonPct(row.pct)}</td>
                              <td>{row.weak_learners}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                <div>
                  <h2 className={styles.sectionTitle}>Ma trận học viên × buổi</h2>
                  <div className={styles.tableRegion} tabIndex={0} aria-label="Ma trận kết quả theo buổi của từng học viên">
                    <table className={styles.table}>
                      <caption>Kết quả từng học viên (chỉ đọc)</caption>
                      <thead>
                        <tr>
                          <th scope="col" className={styles.stickyCol}>Học viên</th>
                          <th scope="col">Trạng thái</th>
                          {report.lessons.map((lesson) => (
                            <th scope="col" key={lesson.tag}>{lesson.label || lesson.tag}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {report.learners.map((learner) => {
                          const hasNumbers = (learner.state === 'graded' || learner.state === 'timed_out') && !learner.unreadable;
                          const cellByTag = new Map(learner.lessons.map((cell) => [cell.tag, cell]));
                          return (
                            <tr key={learner.student_id}>
                              <th scope="row" className={styles.stickyCol}>
                                <span>{learner.name || learner.student_code || learner.student_id}</span>
                                {learner.student_code && (
                                  <span className={styles.learnerSub}>{learner.student_code}</span>
                                )}
                                {learner.moved_or_archived && (
                                  <span className={styles.learnerSub}>Đã chuyển lớp / lưu trữ</span>
                                )}
                              </th>
                              <td>
                                {learner.unreadable ? 'Không đọc được' : learnerStateLabel(learner.state)}
                                {learner.baseline === 'first_attempt' && (
                                  <span className={styles.learnerSub}>Mốc lần làm đầu</span>
                                )}
                              </td>
                              {report.lessons.map((lesson) => {
                                if (!hasNumbers) {
                                  return (
                                    <td key={lesson.tag} className={styles.muted}>
                                      {learner.unreadable ? 'Không đọc được' : '—'}
                                    </td>
                                  );
                                }
                                const cell = cellByTag.get(lesson.tag);
                                if (!cell) {
                                  return <td key={lesson.tag} className={styles.muted}>—</td>;
                                }
                                const weak = cell.weak || isWeakPct(cell.pct);
                                return (
                                  <td key={lesson.tag} className={weak ? styles.weakCell : undefined}>
                                    <span>{cell.correct}/{cell.total} ({formatLessonPct(cell.pct)})</span>
                                    {weak && learner.weakest.includes(lesson.tag) && (
                                      <span className={styles.weakBadge}>Cần ôn</span>
                                    )}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}
      </main>
    </>
  );
}
