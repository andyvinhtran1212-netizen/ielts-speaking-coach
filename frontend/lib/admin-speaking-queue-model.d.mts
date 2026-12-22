export type MockQueueRef = { id: string; name: string };
export type MockQueueItem = {
  sittingId: string;
  exam: { id: string; title: string };
  name: string;
  cohort: MockQueueRef | null;
  submittedAt: string | null;
  waitedHours: number | null;
  overdue: boolean | null;
  claimedBy: MockQueueRef | null;
};
export type MockQueue = { items: MockQueueItem[]; overdueHours: number | null; dropped: number };
export type MockQueueRow = {
  key: string;
  name: string;
  exam: string;
  cohort: string;
  submitted: string;
  waited: string;
  overdue: boolean;
  claimedBy: string;
  href: string | null;
};
export function normalizeMockQueue(payload: unknown): MockQueue | null;
export function waitedText(hours: unknown): string | null;
export function mockReviewDeskHref(examId: string, sittingId: string): string;
export function queueRows(items: MockQueueItem[] | null | undefined, options: { canOpen: boolean }): MockQueueRow[];
export function examOptions(items: MockQueueItem[] | null | undefined): { id: string; title: string }[];
