export type ParsedReviewVocabEntry = {
  raw: string;
  headword: string;
  definitionVi: string | null;
};

export function splitReviewVocabRows(value: unknown): string[];

export function hasAnyReviewVocab(reviewItems: unknown): boolean;

export function parseReviewVocabEntry(raw: unknown): ParsedReviewVocabEntry;

export function extractReviewContextSentence(input?: {
  evidenceQuote?: unknown;
  sourceExcerpt?: unknown;
  script?: unknown;
  scriptExtract?: unknown;
  prompt?: unknown;
}): string | null;
