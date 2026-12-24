'use client';

// /course/exercises with learner_v2 (BaiTapPhatAm, BaiTapTuVungNguPhap).
//
// Only the frame and the styles are new. `CourseBehavior` is the same one the
// old page runs: it owns saving, grading, recording and section weights, and
// draws into the `cx-*` ids below, so this shell must keep every one of them.
// React renders those blocks empty and never writes inside them again.
import { LearnerPage } from '@/components/learner/learner-page';

import { CourseBehavior } from './course-behavior';
import { COURSE_TITLE, COURSE_TITLE_META, SAVE_NOTE_IDLE } from './course-copy';
import styles from './course-exercises-v2.module.css';

export function CourseExercisesV2() {
  return (
    <LearnerPage
      title={<span id="cx-title">{COURSE_TITLE}</span>}
      lead={<span id="cx-title-meta">{COURSE_TITLE_META}</span>}
      crumbs={[{ label: 'Lớp của tôi', href: '/course/assigned' }, { label: 'Bài tập' }]}
    >
      <div className={styles.work}>
        <div
          className="cx-save-note"
          id="cx-save-note"
          data-state="idle"
          role="status"
          aria-live="polite"
          aria-label="Trạng thái lưu bài"
        >
          <span id="cx-save-note-text">{SAVE_NOTE_IDLE}</span>
        </div>
        <div className="cx-stage" id="cx-stage" hidden>
          <span className="cx-stage__label" id="cx-stage-label" />
          <span className="cx-timer" id="cx-timer" role="timer" hidden />
          <span className="cx-stage__ticks" id="cx-stage-ticks" aria-hidden="true" />
        </div>
        <div id="cx-loading" className="cx-empty" role="status">Đang mở bài tập…</div>
        <div id="cx-error" className="cx-empty cx-error" role="alert" hidden />
        <section id="cx-q" className="cx-q" hidden />
        <div className="cx-next" id="cx-next" hidden />
        <section id="cx-done" className="cx-done" hidden />
        <section id="cx-reading" className="cx-reading" hidden />
        <section id="cx-listening" className="cx-listening" hidden />
        <section id="cx-pronunciation" className="cx-pronunciation" hidden />
        <section id="cx-report" className="cx-report" hidden />
      </div>
      <CourseBehavior />
    </LearnerPage>
  );
}
