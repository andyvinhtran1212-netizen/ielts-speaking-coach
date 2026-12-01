'use client';

// Result-sheet frame on the Writing result (RESULTSHEET-0065 T20). Drawn only
// under `learner_v2` (see `writing-result-tree-switch.tsx`); with the flag off
// none of this module is loaded and the legacy sheet is unchanged.
//
// - Waiting essays show the progress steps instead of the old card (FR-052).
// - A delivered sheet gets "Nguồn chấm" (FR-051), "Làm gì tiếp" (FR-050) and a
//   learn link on each "việc cần sửa" row (FR-056).
// - "Làm lại" has no same-prompt route for Writing yet (spec plan 5.4, CHƯA
//   KIỂM): `WRITING_RETRY_HREF` stays `null`, so the exit, its credit line and
//   the empty-credits notice are left out until a route exists. Nothing is guessed.
// - `review_mode` and `credit_source` are not on the essay payload today: the
//   source line then claims only what `band_source` proves, and carries no
//   "khoá online"/"lớp" part (the model treats an absent field as unknown).
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useEffect, useMemo, useState } from 'react';

import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';
import { ResultGradingSource } from '@/components/ui/result/result-grading-source';
import { ResultNextSteps } from '@/components/ui/result/result-next-steps';
import { ResultPendingReview } from '@/components/ui/result/result-pending-review';
import { RetryCreditLine } from '@/components/ui/result/retry-credit-line';
import styles from '@/components/ui/result/result-sheet.module.css';
import { getBrowserJson } from '@/lib/browser-api';
import { normalizeMyCourses } from '@/lib/account-model.mjs';
import { formatWritingDate } from '@/lib/writing-result-model.mjs';
import { normalizeClassAssignment } from '@/lib/my-class-model.mjs';
import { resultExits } from '@/lib/result-next-step-model.mjs';
import { RETRY_CREDIT_UNITS } from '@/lib/retry-credit-model.mjs';

/** Route that restarts Writing on the same prompt: none exists yet, so the exit is hidden. */
export const WRITING_RETRY_HREF: string | null = null;

type ReviewMode = 'ai_instant' | 'teacher_review' | null | undefined;

export function WritingPendingV2({ essay }: { essay: any }) {
  return (
    <div className="av2-root" id="state-not-delivered">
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
    <div className="av2-root">
      <ResultGradingSource
        bandSource={feedback?.band_source}
        reviewMode={essay?.review_mode as ReviewMode}
        creditSource={essay?.credit_source}
      />
    </div>
  );
}

function writingAssignmentHref(row: { assignment: { skill: string } }) {
  // A Writing give opens on the Writing dashboard without a request; any other
  // skill needs a POST to resolve its item, so it offers no direct link here.
  return row.assignment.skill === 'writing' ? '/writing/dashboard' : null;
}

export function WritingNextStepsV2({ hasAnnotations }: { hasAnnotations: boolean }) {
  const [assignments, setAssignments] = useState<any[] | null>(null);
  const [balance, setBalance] = useState<number | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    (async () => {
      try {
        const data: any = await getBrowserJson('/api/class/my-assignments', undefined, abort.signal);
        const rows = Array.isArray(data?.assignments) ? data.assignments.map(normalizeClassAssignment).filter(Boolean) : null;
        if (!abort.signal.aborted) setAssignments(rows);
      } catch {
        // A failed source is skipped: "Bài tiếp" falls back to the next source (FR-050).
      }
    })();
    return () => abort.abort();
  }, []);

  useEffect(() => {
    if (!WRITING_RETRY_HREF) return undefined;
    const abort = new AbortController();
    (async () => {
      try {
        const courses = normalizeMyCourses(await getBrowserJson('/api/me/courses', undefined, abort.signal));
        if (!abort.signal.aborted && courses) setBalance(courses.total);
      } catch {
        // Unknown balance: no credit line, no guess (FR-058).
      }
    })();
    return () => abort.abort();
  }, []);

  const exits = useMemo(() => resultExits({
    skill: 'writing',
    hasAnnotations,
    retryHref: WRITING_RETRY_HREF,
    assignments,
    assignmentHref: writingAssignmentHref,
  }), [assignments, hasAnnotations]);

  const retryExtra = WRITING_RETRY_HREF ? (
    <>
      <RetryCreditLine units={RETRY_CREDIT_UNITS.writing} balance={balance} />
      {balance === 0 ? <CreditsEmptyNotice className={styles.credit} /> : null}
    </>
  ) : null;

  return (
    <div className="av2-root">
      <ResultNextSteps exits={exits as any} retryExtra={retryExtra} />
    </div>
  );
}
