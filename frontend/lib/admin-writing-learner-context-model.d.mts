export const MAX_PRIOR_WRITING_ESSAYS: 3;

export const LEARNER_WRITING_STATE_LABELS: Readonly<{
  in_progress: string;
  submitted: string;
  done: string;
  failed: string;
  abandoned: string;
  other: string;
}>;

export type PriorWritingEssayRow = {
  id: string;
  dateLabel: string;
  taskLabel: string;
  state: string;
  stateLabel: string;
  bandText: string | null;
  openHref: string | null;
};

export type RepeatedWritingErrorItem = {
  mistakeType: string;
  criterion: string | null;
  count: number | null;
};

export type LearnerWritingContextParsed =
  | {
      ok: false;
      errorMessage: string;
      profileHref: string | null;
    }
  | {
      ok: true;
      isFirstEssay: boolean;
      hasMore: boolean;
      emptyMessage: string | null;
      totalPriorCount: number;
      priorEssays: PriorWritingEssayRow[];
      repeatedErrors: RepeatedWritingErrorItem[];
      repeatedErrorsFailed: boolean;
      summaryText: string;
      profileHref: string | null;
    };

export function learnerRefForDetail(detail: unknown): string | null;
export function shouldShowLearnerWritingContext(detail: unknown): boolean;
export function learnerWritingAttemptsPath(detail: unknown): string | null;
export function learnerWritingProfileHref(
  ref: string | null | undefined,
  options?: { resolveLiveHref?: (href: string | null) => string | null },
): string | null;
export function buildLearnerWritingContextView(
  payload: unknown,
  options?: {
    currentEssayId?: string;
    currentSubmittedAt?: string | null;
    learnerRef?: string | null;
    resolveLiveHref?: (href: string | null) => string | null;
  },
): LearnerWritingContextParsed;
