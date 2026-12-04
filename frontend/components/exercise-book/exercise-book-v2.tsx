'use client';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
import { LearnerFrame } from '@/components/learner/learner-frame';
import { Breadcrumb, type BreadcrumbItem } from '@/components/ui/breadcrumb';
import { av2FontClass } from '@/styles/av2/fonts';

import { ExerciseBookAssignments } from './exercise-book-assignments';
import { LearnerReview } from './exercise-book-review';
import { ExerciseBookRunner } from './exercise-book-runner';
import styles from './exercise-book-v2.module.css';

export type ExerciseBookV2Props =
  | { kind: 'assignments' }
  | { kind: 'runner'; testId: string; classItem: string | null }
  | { kind: 'review'; attemptId: string };

function withViewAll(pathname: string, search: string): string {
  try {
    const params = new URLSearchParams(search || '');
    params.set('view', 'all');
    return `${pathname}?${params.toString()}`;
  } catch {
    return `${pathname}?view=all`;
  }
}

function routeMeta(props: ExerciseBookV2Props, search: string): { crumbs: BreadcrumbItem[]; classicHref: string } {
  const baseCrumbs: BreadcrumbItem[] = [
    { label: 'Lộ trình', href: '/course' },
    { label: 'Lớp học', href: '/course/assigned' },
  ];
  if (props.kind === 'assignments') {
    return {
      crumbs: [...baseCrumbs, { label: 'Sách bài tập Listening' }],
      classicHref: withViewAll('/listening/exercise-book', search),
    };
  }
  if (props.kind === 'runner') {
    return {
      crumbs: [
        ...baseCrumbs,
        { label: 'Sách bài tập Listening', href: '/listening/exercise-book' },
        { label: 'Làm bài' },
      ],
      classicHref: withViewAll(`/listening/exercise-book/tests/${encodeURIComponent(props.testId)}`, search),
    };
  }
  return {
    crumbs: [
      ...baseCrumbs,
      { label: 'Sách bài tập Listening', href: '/listening/exercise-book' },
      { label: 'Tự đối chiếu' },
    ],
    classicHref: withViewAll(`/listening/exercise-book/attempts/${encodeURIComponent(props.attemptId)}/review`, search),
  };
}

export function ExerciseBookV2(props: ExerciseBookV2Props) {
  const search = useLocationSearch();
  const meta = routeMeta(props, search);

  return (
    <div className={`av2-root ${av2FontClass}`}>
      <LearnerFrame>
        <div className={styles.page}>
          <div className={styles.inner}>
            <div className={styles.topBar}>
              <Breadcrumb items={meta.crumbs} />
              <a className={styles.classicLink} href={meta.classicHref}>Giao diện cũ</a>
            </div>

            {props.kind === 'assignments' ? <ExerciseBookAssignments embedded /> : null}
            {props.kind === 'runner' ? (
              <ExerciseBookRunner embedded testId={props.testId} classItem={props.classItem} />
            ) : null}
            {props.kind === 'review' ? <LearnerReview embedded attemptId={props.attemptId} /> : null}
          </div>
        </div>
      </LearnerFrame>
    </div>
  );
}
