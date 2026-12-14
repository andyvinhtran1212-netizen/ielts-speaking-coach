export type LearnerV2Hint = 'on' | 'off' | null;
export const LEARNER_V2_HINT_PREFIX: 'aver:learner_v2_hint:';

export function readLearnerV2Hint(accountId: string | null, storage?: Storage | null): LearnerV2Hint;
export function writeLearnerV2Hint(accountId: string | null, value: 'on' | 'off', storage?: Storage | null): void;
export function clearLearnerV2Hints(storage?: Storage | null): void;
export function clearForeignLearnerV2Hints(keepAccountId: string, storage?: Storage | null): void;
export function readEffectiveLearnerV2Hint(
  accountId: string | null,
  status: 'initial-loading' | 'signed-in' | 'signed-out',
  storage?: Storage | null,
): LearnerV2Hint;
export function subscribeLearnerV2Hint(listener: () => void): () => void;
