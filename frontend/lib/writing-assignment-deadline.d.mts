export declare function escapeDeadlineHtml(s: unknown): string;
export declare function formatVnDay(iso: string | null | undefined, nowMs?: number): string;
export declare function formatDeadlineDate(iso: string | null | undefined, nowMs?: number): string;
export declare function formatWritingDeadline(
  iso: string | null | undefined,
  nowMs?: number,
): { urgency: string; label: string } | null;
export declare function buildAssignmentDeadlineHtml(
  deadlineIso: string | null | undefined,
  nowMs?: number,
): string;
