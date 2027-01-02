'use client';

// Result-sheet frame on the Writing result (RESULTSHEET-0065 T20). Drawn only
// under `learner_v2` (see `writing-result-tree-switch.tsx`); with the flag off
// none of this module is loaded and the legacy sheet is unchanged.
//
// - Waiting essays show the progress steps instead of the old card (FR-052).
// - A delivered sheet gets "Nguồn chấm" (FR-051), "Làm gì tiếp" (FR-050) and a
//   learn link on each "việc cần sửa" row (FR-056).
// - "Bài tiếp" reads `/api/student/today` for the learner's `next_lesson`,
//   falling back to the Writing hub when absent or unavailable. Open assignments
//   are still omitted here because the dashboard only opens one through an
//   admission-controlled flow (`nextStep` skips assignments without `assignmentHref`).
// - "Làm lại" ("Viết lại bài này") has no same-prompt route for Writing yet
//   (spec plan 5.4, CHƯA KIỂM): `WRITING_RETRY_HREF` stays `null`, so the exit,
//   its credit line and the empty-credits notice stay hidden until D-020.
// - With a zero balance on an online (or unknown) source, the empty-credits
//   notice reads `GET /api/me/courses` and site-info together
//   (CREDITS-EMPTY-WIRE-ONLINE-1, D-325): exactly one active online course with
//   Writing gives its renew button or the "contact Aver" block; none, several
//   or a failed read keeps the generic line plus a link to /account.
// - `review_mode` and `credit_source` come from `GET /my-essays/{id}` (RESULTSHEET-0065
//   FR-051). `review_mode: null` is the column's own NULL (class/admin flow: the
//   teacher reviews first); a key that is absent means the backend could not read it,
//   and the source line then claims only what `band_source` proves. `credit_source`
//   null/absent adds no "khoá online"/"lớp" part.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useEffect, useMemo, useState } from 'react';

import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';
import { Task1LearnLinks } from '@/components/writing/task1-learn-links';
import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import { ResultPendingReview } from '@/components/ui/result/result-pending-review';
import { RetryCreditLine } from '@/components/ui/result/retry-credit-line';
import { useTodayNextLesson } from '@/components/ui/result/use-today-next-lesson';
import styles from '@/components/ui/result/result-sheet.module.css';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { getBrowserJson } from '@/lib/browser-api';
import { courseRenewAction, onlineSkillRenewOrder, selectExpiredSkillCourse, selectOnlineSkillCourse } from '@/lib/online-skill-course.mjs';
import { courseRenewTarget } from '@/lib/public-commerce.mjs';
import { normalizeSiteInfo, type SiteContact } from '@/lib/site-info-model.mjs';
import {
  creditsEmpty,
  creditsLine,
  normalizeSkillHub,
  type SkillHubCredits,
} from '@/lib/skill-hub-model.mjs';
import { selfPracticeRetryHref } from '@/lib/writing-self-practice-model.mjs';
import { formatWritingDate } from '@/lib/writing-result-model.mjs';
import { resultExits } from '@/lib/result-next-step-model.mjs';
import { RETRY_CREDIT_UNITS } from '@/lib/retry-credit-model.mjs';

/** Route that restarts Writing on the same prompt: none exists yet, so the exit is hidden. */
export const WRITING_RETRY_HREF: string | null = null;

const ACCOUNT = liveHref({ href: '/account', today: null });

type ReviewMode = 'ai_instant' | 'teacher_review' | null | undefined;
/** What the empty-credits notice needs; `canRenew: null` is "no single course to name". */
type Renewal = {
  canRenew: boolean | null;
  renewHref?: string;
  renewOrderHref?: string;
  renewCredits: number | null;
  nextStartsAt?: string | null;
  nextCredits?: number | null;
  contact: SiteContact | null;
};

/** Never rejects: a failed read is `null`, so the notice falls back to its generic line. */
async function readOrNull<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch {
    return null;
  }
}

async function loadRenewal(signal: AbortSignal): Promise<Renewal> {
  const [courses, site] = await Promise.all([
    readOrNull(() => getBrowserJson('/api/me/courses', undefined, signal)),
    readOrNull(() => getBrowserJson('/api/public/site-info', undefined, signal)),
  ]);
  const running = selectOnlineSkillCourse(courses, 'writing');
  // COURSE-RENEW-PENDING-ORDER-1: an open renewal order wins over can_renew.
  // With no active Writing course (it has just expired), the order is read on
  // its own, only when exactly one Writing course carries one.
  const orderCode = running ? running.renewOrderCode : onlineSkillRenewOrder(courses, 'writing');
  // Item 1246: nothing running, and one expired Writing course that can be renewed.
  const course = running ?? selectExpiredSkillCourse(courses, 'writing');
  const resolve = (path: string) => liveHref({ href: path, today: null });
  const action = orderCode
    ? courseRenewAction({ renewOrderCode: orderCode, canRenew: false }, resolve)
    : courseRenewAction(course, resolve, () => courseRenewTarget(course?.slug, resolve));
  if (orderCode) {
    return {
      // Order page not live: no single action to name, the generic line.
      canRenew: action ? false : null,
      renewOrderHref: action?.href,
      renewCredits: null,
      contact: site ? normalizeSiteInfo(site).contact : null,
    };
  }
  const href = action?.kind === 'renew' ? action.href : null;
  // A renewable course whose renew page is not live (commerce off) has no
  // button to show: fall back to the generic line and /account.
  const canRenew = course ? (course.canRenew && !href ? null : course.canRenew) : null;
  return {
    canRenew,
    renewHref: href ?? undefined,
    renewCredits: course?.renewCredits ?? null,
    nextStartsAt: course?.nextStartsAt ?? null,
    nextCredits: course?.nextCredits ?? null,
    contact: site ? normalizeSiteInfo(site).contact : null,
  };
}

export function WritingPendingV2({ essay, fromMyClass = false }: { essay: any; fromMyClass?: boolean }) {
  return (
    <div className={`av2-root ${styles.embed} ${styles.embedPending}`} id="state-not-delivered">
      <ResultPendingReview
        status={String(essay?.status || '')}
        reviewMode={essay?.review_mode as ReviewMode}
        submittedAt={formatWritingDate(essay?.created_at)}
        backHref={fromMyClass ? '/course/assigned' : '/writing/dashboard'}
        backLabel={fromMyClass ? 'Lớp học của tôi' : undefined}
      />
    </div>
  );
}

export function WritingSourceV2({ feedback, essay }: { feedback: any; essay: any }) {
  return (
    <div className={`av2-root ${styles.embed}`}>
      <ResultGradingSource
        bandSource={feedback?.band_source}
        reviewMode={essay?.review_mode as ReviewMode}
        creditSource={essay?.credit_source}
      />
    </div>
  );
}

export function WritingNextStepsV2({ hasAnnotations, essay }: { hasAnnotations: boolean; essay?: any }) {
  const [credits, setCredits] = useState<SkillHubCredits | null>(null);
  /** `null` until both reads have settled, so no link flashes before a renew button. */
  const [renewal, setRenewal] = useState<Renewal | null>(null);
  const nextLesson = useTodayNextLesson();
  const retryHref = selfPracticeRetryHref(essay) ?? WRITING_RETRY_HREF;

  useEffect(() => {
    setCredits(null);
    if (!retryHref) return undefined;
    const abort = new AbortController();
    (async () => {
      try {
        const raw = await getBrowserJson(
          '/api/student/skill-hub',
          new URLSearchParams({ skill: 'writing' }),
          abort.signal,
        );
        if (abort.signal.aborted) return;
        const hub = normalizeSkillHub(raw, 'writing');
        setCredits(hub && !hub.degraded.has('credits') ? hub.credits : null);
      } catch {
        if (!abort.signal.aborted) setCredits(null);
      }
    })();
    return () => abort.abort();
  }, [retryHref]);

  const exits = useMemo(() => resultExits({
    skill: 'writing',
    hasAnnotations,
    retryHref,
    retryLabel: 'Viết lại bài này',
    nextLesson,
  }), [hasAnnotations, retryHref, nextLesson]);

  const creditLine = creditsLine(credits, 'writing');
  const showEmpty = creditsEmpty(credits);
  const source = essay?.credit_source;
  // A class learner is sent to the teacher: no course or contact read for them.
  const wantsRenewal = Boolean(retryHref) && showEmpty && source !== 'class';

  useEffect(() => {
    setRenewal(null);
    if (!wantsRenewal) return undefined;
    const abort = new AbortController();
    void loadRenewal(abort.signal).then((next) => {
      if (!abort.signal.aborted) setRenewal(next);
    });
    return () => abort.abort();
  }, [wantsRenewal]);

  const retryExtra = retryHref && (showEmpty || creditLine?.kind === 'count') ? (
    <>
      <RetryCreditLine
        units={RETRY_CREDIT_UNITS.writing}
        balance={creditLine?.total}
        skillLabel={Number.isInteger(credits?.skillTotal) ? 'Writing' : null}
      />
      {showEmpty ? (
        <CreditsEmptyNotice
          source={source}
          canRenew={renewal?.canRenew}
          renewHref={renewal?.renewHref}
          renewOrderHref={renewal?.renewOrderHref}
          renewCredits={renewal?.renewCredits}
          nextStartsAt={renewal?.nextStartsAt}
          nextCredits={renewal?.nextCredits}
          contact={renewal?.contact}
          className={styles.credit}
        />
      ) : null}
      {showEmpty && renewal && (source !== 'online' || renewal.canRenew === null) && ACCOUNT ? (
        <p className={styles.credit}>
          <a className={styles.fixLink} href={ACCOUNT}>Xem khoá học và lượt AI</a>
        </p>
      ) : null}
    </>
  ) : null;

  return (
    <div className={`av2-root ${styles.embed} ${styles.embedNext}`}>
      {essay?.task_type === 'task1_academic' ? <Task1LearnLinks className={styles.credit} /> : null}
      <ResultNextSteps exits={exits as any} retryExtra={retryExtra} />
    </div>
  );
}
