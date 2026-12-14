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
// - `review_mode` and `credit_source` come from `GET /my-essays/{id}` (RESULTSHEET-0065
//   FR-051). `review_mode: null` is the column's own NULL (class/admin flow: the
//   teacher reviews first); a key that is absent means the backend could not read it,
//   and the source line then claims only what `band_source` proves. `credit_source`
//   null/absent adds no "khoá online"/"lớp" part.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useEffect, useMemo, useState } from 'react';

import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';
import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import { ResultPendingReview } from '@/components/ui/result/result-pending-review';
import { RetryCreditLine } from '@/components/ui/result/retry-credit-line';
import { useTodayNextLesson } from '@/components/ui/result/use-today-next-lesson';
import styles from '@/components/ui/result/result-sheet.module.css';
import { getBrowserJson } from '@/lib/browser-api';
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

type ReviewMode = 'ai_instant' | 'teacher_review' | null | undefined;

export function WritingPendingV2({ essay }: { essay: any }) {
  return (
    <div className={`av2-root ${styles.embed}`} id="state-not-delivered">
      <ResultPendingReview
        status={String(essay?.status || '')}
        reviewMode={essay?.review_mode as ReviewMode}
        submittedAt={formatWritingDate(essay?.created_at)}
        backHref="/writing/dashboard"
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
  const retryExtra = retryHref && (showEmpty || creditLine?.kind === 'count') ? (
    <>
      <RetryCreditLine units={RETRY_CREDIT_UNITS.writing} balance={credits!.total} />
      {showEmpty ? <CreditsEmptyNotice source={essay?.credit_source} className={styles.credit} /> : null}
    </>
  ) : null;

  return (
    <div className={`av2-root ${styles.embed} ${styles.embedNext}`}>
      <ResultNextSteps exits={exits as any} retryExtra={retryExtra} />
    </div>
  );
}
