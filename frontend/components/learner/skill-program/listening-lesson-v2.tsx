'use client';

// v2 of /listening/general/[lessonId], /listening/ielts/[lessonId] and
// /listening/lessons/[lessonId] (sheet ChuongTrinhKyNang, screen 3): goals, then
// the exercises. The API has no explanation, example or next lesson, so those
// blocks of the sheet are left out.
import { PURPOSE, useListeningLesson } from '@/app/(authed-listening)/listening/lessons/[lessonId]/lesson-detail';
import {
  ListError, ListLoading, PracticeList, PracticeListFrame, type PracticeListRow,
} from '@/components/learner/practice-list/practice-list';
import listStyles from '@/components/learner/practice-list/practice-list.module.css';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { listeningProgrammePath } from '@/lib/listening-library-context.mjs';
import { skillProgramRouteMeta } from '@/lib/skill-program-v2-model.mjs';

import styles from './listening-programme-v2.module.css';

type Origin = 'general' | 'ielts' | 'lessons';
type LessonPage = ReturnType<typeof useListeningLesson>;
type Form = Extract<LessonPage['state'], { status: 'ready' }>['lesson']['forms'][number];

const PROGRAMME_LABELS = { general: 'Listening tổng quát', ielts: 'IELTS Listening Practice' } as const;

function formRow(form: Form, index: number, { resultHref, formHref }: ReturnType<LessonPage['formLinks']>): PracticeListRow {
  const status = form.status === 'completed' ? 'done' : form.status === 'in_progress' ? 'doing' : 'todo';
  return {
    key: form.id,
    title: form.title,
    sub: [
      `Lượt ${index + 1}`,
      PURPOSE[form.purpose] || 'Bài nghe',
      form.replay === 'once' ? 'nghe một lần' : 'được nghe lại',
      form.checkedCount ? `${form.checkedCount} câu kiểm tra tự động` : '',
      form.selfReviewCount ? `${form.selfReviewCount} câu tự đối chiếu` : '',
    ].filter(Boolean).join(' · '),
    facts: {
      count: form.itemCount ? `${form.itemCount} câu` : null,
      duration: form.durationSeconds ? `${Math.max(1, Math.ceil(form.durationSeconds / 60))} phút` : null,
    },
    status,
    last: {
      title: status === 'done' ? 'Đã nộp' : status === 'doing' ? 'Đang dở' : 'Chưa làm',
      detail: form.assisted ? 'có mở đối chiếu khi làm' : null,
    },
    action: resultHref
      ? { label: 'Xem lại', href: resultHref }
      : { label: status === 'doing' ? 'Làm tiếp' : 'Làm bài', href: formHref },
  };
}

export function ListeningLessonV2({ lessonId, origin }: { lessonId: string; origin: Origin }) {
  const { state, retry, programmeHref, formLinks } = useListeningLesson(lessonId);
  const lesson = state.status === 'ready' ? state.lesson : null;
  const programme = lesson ? listeningProgrammePath(lesson.programmeId) : origin === 'lessons' ? null : origin;
  const parents = [
    { label: 'Listening', href: '/listening' },
    ...(programme ? [{ label: PROGRAMME_LABELS[programme], href: lesson ? programmeHref : `/listening/${programme}` }] : []),
  ];
  const path = skillProgramRouteMeta('listening-lesson', { lessonId, origin }).classicHref.replace('?view=all', '');

  let body;
  if (state.status === 'loading') {
    body = <ListLoading title="Đang tải bài học" />;
  } else if (state.status === 'error') {
    const back = parents[parents.length - 1];
    body = state.missing ? (
      <PageState
        kind="empty"
        title="Bài học này không còn"
        body="Bài có thể đã được gỡ hoặc liên kết không đúng."
        action={<Button href={back.href}>Về {back.label}</Button>}
      />
    ) : <ListError title="Chưa tải được bài học." onRetry={retry} />;
  } else {
    const { outcomes, forms, partial } = state.lesson;
    body = (
      <>
        {partial ? <Notice kind="warning" live="status" className={listStyles.notice}>Tiến độ có thể chưa đầy đủ. Bạn vẫn làm bài được.</Notice> : null}
        {outcomes.length ? (
          <section className={styles.block} aria-labelledby="lesson-goals">
            <h2 id="lesson-goals" className={styles.blockTitle}>Mục tiêu</h2>
            <ul className={styles.goals}>{outcomes.map((outcome) => <li key={outcome}>{outcome}</li>)}</ul>
          </section>
        ) : null}
        <section aria-labelledby="lesson-forms">
          <h2 id="lesson-forms" className={styles.blockTitle}>Bài luyện kèm</h2>
          {forms.length ? (
            <>
              <p className={styles.note}>Không chấm band. Bạn đối chiếu được từng câu.</p>
              <PracticeList
                label="Bài luyện kèm"
                titleLabel="Bài nghe"
                columns={[{ key: 'count', label: 'Số câu', width: '90px' }, { key: 'duration', label: 'Thời lượng', width: '100px' }]}
                lastLabel="Trạng thái"
                rows={forms.map((form, index) => formRow(form, index, formLinks(form)))}
              />
            </>
          ) : <PageState kind="empty" title="Chưa có bài nghe nào" body="Bài nghe sẽ hiện ở đây khi được phát hành." />}
        </section>
      </>
    );
  }

  return (
    <PracticeListFrame title={lesson?.title ?? 'Bài học Listening'} lede={lesson?.instructions ?? ''} parents={parents} path={path}>
      {body}
    </PracticeListFrame>
  );
}
