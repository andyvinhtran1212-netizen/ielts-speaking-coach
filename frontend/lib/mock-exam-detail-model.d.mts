export type DetailTabId = 'de' | 'thi-sinh' | 'theo-doi' | 'cham' | 'phan-tich' | 'tra-ket-qua' | 'nhat-ky';
export type SelfPacedStatus = 'not_started' | 'in_progress' | 'submitted' | 'missed';
export type DetailExamMode = 'live' | 'self_paced';

export type DetailTabDef = { id: DetailTabId; label: string };
export const DETAIL_TABS: readonly DetailTabDef[];
export const SECTION_LABELS: Readonly<Record<string, string>>;
export const SELF_PACED_STATUS_LABELS: Readonly<Record<SelfPacedStatus, string>>;

export type HumanizedEvent = {
  id: string;
  time: string;
  actor: string;
  summary: string;
};

export type AudienceItem = {
  id: string;
  name: string;
  source: string;
  selected: boolean;
  skills: string[];
  excludedReason: string;
};

export function normalizeExamMode(value: unknown): DetailExamMode;
export function defaultTabForState(state: string | null | undefined): DetailTabId;
export function resolveDetailTab(rawTab: string | null | undefined, state: string | null | undefined): DetailTabId;
export function normalizeDetailLiveSnapshot(raw: unknown): Record<string, any> | null;
export function selfPacedStudentStatus(student: any, exam: { openUntil?: string | null } | null | undefined, nowMs?: number): SelfPacedStatus;
export function activeSelfPacedSection(student: any, configuredSections?: string[]): string | null;
export function canAddExtraTime(mode: DetailExamMode, student: any, exam: { openUntil?: string | null } | null | undefined, nowMs?: number): boolean;
export function formatVnDateTime(value: string | number | null | undefined): string;
export function formatVnTime(value: string | number | null | undefined): string;
export function formatClock(seconds: number | null | undefined): string;
export function humanizeEvent(event: unknown): HumanizedEvent;
export function normalizeEvents(raw: unknown): HumanizedEvent[] | null;
export function normalizeAudienceItems(raw: unknown): AudienceItem[] | null;
export function legacyConsoleHref(examId: string, tab?: string): string;
export function isConflictError(err: unknown): boolean;
