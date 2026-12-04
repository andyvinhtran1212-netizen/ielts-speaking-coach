export type QueueLane = 'grading' | 'graded' | 'reviewed' | 'delivered' | 'all' | 'mock';
export type QueueFilters = {
  lane: QueueLane;
  page: number;
  pageSize: number;
  cohortId: string;
  mockExamId: string;
  aiFailed: boolean;
  reviewView: string;
  sort: string;
  overdue: boolean;
  embed: boolean;
  queueStatus: string;
  query: string;
};
export type QueueRow = {
  id: string; studentId: string | null; studentName: string | null; studentCode: string | null;
  taskType: string; status: string; analysisLevel: number | null; selectedModel: string | null;
  wordCount: number; createdAt: string | null; deliveredAt: string | null; errorMessage: string | null;
  sittingId: string | null; gradingSkippedAt: string | null; band: number | null;
  deadline: string | null; task1ImageMissing: boolean;
  cohort: { id: string; name: string | null } | null;
  waitedFrom: string | null;
  nextLessonDate: string | null;
  overdue: boolean | null;
  review: {
    id: string;
    status: string;
    claimedBy: string | null;
    claimedByName: string | null;
    claimedAt: string | null;
  } | null;
};
export type QueueCohort = { id: string; name: string };
export type QueueBanner = null | { kind: 'success' | 'error'; text: string };
export type QueueConfirm = null | { kind: 'deliver'; ids: string[] } | { kind: 'skip' | 'grade'; row: QueueRow };
