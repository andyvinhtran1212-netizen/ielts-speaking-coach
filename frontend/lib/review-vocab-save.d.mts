export type ParsedReviewVocabEntry = {
  raw: string;
  headword: string;
  definitionVi: string | null;
};

export function splitReviewVocabRows(value: unknown): string[];

export function hasAnyReviewVocab(reviewItems: unknown): boolean;

export function parseReviewVocabEntry(raw: unknown): ParsedReviewVocabEntry;

export function extractReviewContextSentence(
  headword: string,
  input?: {
    evidenceQuotes?: unknown[];
    evidenceQuote?: unknown;
    sourceExcerpt?: unknown;
    script?: unknown;
    scriptExtract?: unknown;
  },
): string | null;

export function wordCardSavePayload(
  card: {
    headword?: unknown;
    definition_vi?: unknown;
    gloss_vi?: unknown;
    definition_en?: unknown;
    example?: unknown;
  } | null | undefined,
  fallbackHeadword?: string | null,
): { entry: ParsedReviewVocabEntry; contextSentence: string | null };
