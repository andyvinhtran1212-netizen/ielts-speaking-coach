'use client';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { Suspense } from 'react';

import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import { ReadingDetailAssets } from '@/app/(authed-reading)/reading/reading-detail-assets';
import { ReadingSkillBehavior } from '@/app/(authed-reading)/reading/skill/reading-skill-behavior';
import { LearnerFrame } from '@/components/learner/learner-frame';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { skillProgramRouteMeta, type SkillProgramRouteKind } from '@/lib/skill-program-v2-model.mjs';
import { av2FontClass } from '@/styles/av2/fonts';

import { ListeningLessonV2 } from './listening-lesson-v2';
import { ListeningLibraryV2 } from './listening-library-v2';
import { ListeningSkillsV2 } from './listening-skills-v2';
import { SkillProgram80Day, SkillProgram80Days } from './skill-program-80-days';
import styles from './skill-program-v2.module.css';

export interface SkillProgramV2Props {
  kind: SkillProgramRouteKind;
  day?: number;
  lessonId?: string;
  origin?: 'general' | 'ielts' | 'lessons';
  slug?: string;
}

/** The Listening lists and lessons bring their own page frame (the practice-list one). */
function listeningPage(props: SkillProgramV2Props) {
  switch (props.kind) {
    case 'listening-general': return <ListeningLibraryV2 programme="general" />;
    case 'listening-ielts': return <ListeningLibraryV2 programme="ielts" />;
    case 'listening-skills': return <ListeningSkillsV2 />;
    case 'listening-lesson': return props.lessonId ? <ListeningLessonV2 lessonId={props.lessonId} origin={props.origin ?? 'lessons'} /> : null;
    default: return null;
  }
}

export function SkillProgramV2(props: SkillProgramV2Props) {
  const listening = listeningPage(props);
  if (listening) return <Suspense fallback={null}>{listening}</Suspense>;

  const meta = skillProgramRouteMeta(props.kind, {
    day: props.day,
    lessonId: props.lessonId,
    origin: props.origin,
    slug: props.slug,
  });

  return (
    <div className={`av2-root ${av2FontClass}`}>
      <LearnerFrame>
        <div className={styles.page}>
          <div className={styles.inner}>
          <div className={styles.topBar}>
            <Breadcrumb items={meta.crumbs} />
            <a className={styles.classicLink} href={meta.classicHref}>Giao diện cũ</a>
          </div>

          <Suspense fallback={<div className={styles.noticeBox} role="status">Đang tải…</div>}>
            {props.kind === '80-days' ? <SkillProgram80Days /> : null}
            {props.kind === '80-day' && props.day ? <SkillProgram80Day day={props.day} /> : null}

            {props.kind === 'reading-skill' ? (
              <div className={styles.embedWrap}>
                <ReadingSkillBehavior embedded />
              </div>
            ) : null}

            {props.kind === 'reading-skill-detail' && props.slug ? (
              <div className={styles.embedWrap}>
                <ReadingDetailAssets />
                <ReadingDetail library="skill" slug={props.slug} embedded />
              </div>
            ) : null}
          </Suspense>
        </div>
      </div>
      </LearnerFrame>
    </div>
  );
}
