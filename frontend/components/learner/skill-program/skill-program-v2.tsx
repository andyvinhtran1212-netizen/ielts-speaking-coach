'use client';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { Suspense } from 'react';

import { ListeningLessonDetail } from '@/app/(authed-listening)/listening/lessons/[lessonId]/lesson-detail';
import { ListeningProgrammeLibrary } from '@/app/(authed-listening)/listening/programme-library';
import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import { ReadingDetailAssets } from '@/app/(authed-reading)/reading/reading-detail-assets';
import { ReadingSkillBehavior } from '@/app/(authed-reading)/reading/skill/reading-skill-behavior';
import { LearnerFrame } from '@/components/learner/learner-frame';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { skillProgramRouteMeta, type SkillProgramRouteKind } from '@/lib/skill-program-v2-model.mjs';
import { av2FontClass } from '@/styles/av2/fonts';

import { SkillProgram80Day, SkillProgram80Days } from './skill-program-80-days';
import styles from './skill-program-v2.module.css';

export interface SkillProgramV2Props {
  kind: SkillProgramRouteKind;
  day?: number;
  lessonId?: string;
  origin?: 'general' | 'ielts' | 'lessons';
  slug?: string;
}

export function SkillProgramV2(props: SkillProgramV2Props) {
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

            {props.kind === 'listening-general' ? (
              <div className={styles.embedWrap}>
                <ListeningProgrammeLibrary
                  embedded
                  programmeId="general-listening-practice"
                  title="General Listening"
                  description="Các bài học theo tình huống và mục tiêu nghe cụ thể. Kết quả dùng để tự đối chiếu, không quy đổi CEFR hay mức độ thành thạo."
                />
              </div>
            ) : null}

            {props.kind === 'listening-ielts' ? (
              <div className={styles.embedWrap}>
                <ListeningProgrammeLibrary
                  embedded
                  programmeId="ielts-listening-practice"
                  title="IELTS Listening Practice"
                  description="Nghe, trả lời và đối chiếu từng câu. Đây là bài luyện tập, không tính band IELTS; Full Test nằm ở khu vực riêng."
                  showIeltsModes
                />
              </div>
            ) : null}

            {props.kind === 'listening-lesson' && props.lessonId ? (
              <div className={styles.embedWrap}>
                <ListeningLessonDetail embedded lessonId={props.lessonId} />
              </div>
            ) : null}

            {props.kind === 'listening-skills' ? (
              <div className={styles.embedWrap}>
                <link rel="stylesheet" href="/css/listening-skills.css" />
                <ListeningSkillsBehavior embedded />
              </div>
            ) : null}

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
