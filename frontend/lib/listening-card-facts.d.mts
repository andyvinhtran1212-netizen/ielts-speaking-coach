export type ListeningCardFactsInput = {
  sourceItemCount?: number | null;
  source_item_count?: unknown;
  bestScore?: string | number | null;
  user_best_score?: unknown;
  best_score?: unknown;
  maxScore?: string | number | null;
  max_score?: unknown;
  scoreMode?: string | null;
  score_mode?: unknown;
  selfCheckCount?: number | null;
  self_check_count?: unknown;
  submittedAttemptCount?: number | null;
  user_submitted_attempt_count?: unknown;
};

export type ListeningCardScoreSegments = {
  prefix: string;
  highlight: string | null;
  suffix: string;
};

export function listeningCardItemText(test: ListeningCardFactsInput | null | undefined): string | null;
export function listeningCardScoreText(test: ListeningCardFactsInput | null | undefined): string | null;
export function splitListeningCardScore(scoreText: string | null | undefined): ListeningCardScoreSegments | null;
