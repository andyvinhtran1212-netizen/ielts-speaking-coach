export type SpeakingTopicVocabMatch = {
  code: string;
  headwords: string[];
};

export function normalizeSpeakingTopicKey(topic: unknown): string;

export function resolveSpeakingTopicVocab(
  topic: unknown,
  map?: Record<string, string | { code?: string; headwords?: string[] }>,
): SpeakingTopicVocabMatch | null;

export function shouldShowSpeakingVocabHints(input: {
  part: unknown;
  mode: unknown;
  isClassAssignment?: unknown;
  topic: unknown;
  map?: Record<string, string | { code?: string; headwords?: string[] }>;
}): SpeakingTopicVocabMatch | null;

export function buildSpeakingVocabHintsPath(
  resolved: SpeakingTopicVocabMatch | null | undefined,
  limit?: number,
): string | null;
