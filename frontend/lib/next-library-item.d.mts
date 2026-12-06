export type NextReadingTestLink = {
  testId: string;
  title: string;
  href: string;
};

export type NextListeningTestLink = {
  id: string;
  title: string;
  href: string;
};

export type LibraryPageFetcher = (path: string, signal?: AbortSignal) => Promise<unknown>;

export function nextReadingItemFromList(input: {
  items: unknown[];
  currentTestId: string;
  effectiveType?: string;
  origin?: string;
}): NextReadingTestLink | null;

export function nextListeningItemFromList(input: {
  items: unknown[];
  currentId: string;
  currentCatalogId?: string | null;
  effectiveType?: string;
  origin?: string;
}): NextListeningTestLink | null;

export function fetchNextReadingTest(input: {
  fetchPage: LibraryPageFetcher;
  currentTestId: string | null | undefined;
  testType?: string | null;
  from?: string | null;
  adminPreview?: boolean;
  share?: string | null;
  sittingId?: string | null;
  classItem?: string | null;
  signal?: AbortSignal;
}): Promise<NextReadingTestLink | null>;

export function fetchNextListeningTest(input: {
  fetchPage: LibraryPageFetcher;
  currentId: string | null | undefined;
  currentCatalogId?: string | null;
  testType?: string | null;
  from?: string | null;
  adminPreview?: boolean;
  sittingId?: string | null;
  classItem?: string | null;
  signal?: AbortSignal;
}): Promise<NextListeningTestLink | null>;

export type ListeningReviewNextSteps = {
  retry: NextListeningTestLink | null;
  next: NextListeningTestLink | null;
  error?: boolean;
};

export function listeningReviewNextStepsFromList(input: {
  items: unknown[];
  currentId?: string | null;
  currentCatalogId?: string | null;
  effectiveType?: string;
  origin?: string;
}): ListeningReviewNextSteps;

export function fetchListeningReviewNextSteps(input: {
  fetchPage: LibraryPageFetcher;
  currentId?: string | null;
  currentCatalogId?: string | null;
  testType?: string | null;
  from?: string | null;
  adminPreview?: boolean;
  sittingId?: string | null;
  classItem?: string | null;
  signal?: AbortSignal;
}): Promise<ListeningReviewNextSteps & { error: boolean }>;
