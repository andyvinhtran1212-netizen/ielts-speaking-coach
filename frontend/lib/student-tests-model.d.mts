export type PublishedMockResultItem = {
  id: string;
  title: string;
  submittedAt: string;
  overall: number | null;
  pendingSkills: string[];
  href: string;
};

export type PublishedMockResultsResult = {
  ok: boolean;
  items: PublishedMockResultItem[];
  nextCursor: string | null;
};

export function formatMockSubmittedAt(iso: string | null | undefined): string;

export function normalizePublishedMockResults(payload: unknown): PublishedMockResultsResult;
