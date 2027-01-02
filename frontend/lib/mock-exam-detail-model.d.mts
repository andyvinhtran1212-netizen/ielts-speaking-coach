export type DetailTabId = 'de' | 'thi-sinh' | 'theo-doi' | 'cham' | 'phan-tich' | 'tra-ket-qua' | 'nhat-ky';
export type SelfPacedStatus = 'not_started' | 'in_progress' | 'submitted' | 'missed';
export type DetailExamMode = 'live' | 'self_paced';

export type DetailTabDef = { id: DetailTabId; label: string };
export const DETAIL_TABS: readonly DetailTabDef[];
export const EXAM_DETAIL_ROUTES_READY: boolean;
export function detailTabs(routesReady: boolean, showAudience?: boolean): readonly DetailTabDef[];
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

export const INSUFFICIENT_ANALYTICS_COPY: string;
export const SCORE_EDIT_FEEDBACK_WARNING: string;
export const RELEASE_INCOMPLETE_COPY: string;
export type ReleaseRosterRow = {
  sittingId: string;
  reviewId: string;
  studentName: string;
  isReady: boolean;
  isReleased: boolean;
  releaseIncomplete: boolean;
};

export type ReleaseOutcome = {
  released: number;
  partial: number;
  skipped: number;
  skippedItems: { sittingId: string; studentName: string; reason: string }[];
};

export type ScoreSkill = 'listening' | 'reading' | 'writing' | 'speaking';

export type ExamAnalysis = {
  minSample: number | null;
  sourcesFailed: string[];
  skills: { key: ScoreSkill; label: string; median: number | null; distribution: { band: number; count: number }[] | null }[];
  questions: {
    key: string;
    label: string;
    topWrong: { number: string; wrong: number; attempted: number; commonAnswer: string }[] | null;
    byType: { type: string; correct: number; total: number }[] | null;
  }[];
  writing: { label: string; essays: number; criteria: { key: string; label: string; median: number | null }[] }[];
  previous: { title: string; skills: { key: string; label: string; learners: number; before: number | null; now: number | null }[] } | null;
};

export function scoreEditNeedsFeedbackWarning(skill: string): boolean;
export function validateScoreEdit(input?: {
  skill?: string;
  band?: string | number | null;
  reason?: string;
}): { ok: true; skill: string; band: number; reason: string } | { ok: false; error: string };
export function makeReleaseRequestKey(): string;
export function shouldRotateReleaseRequestKey(err: unknown): boolean;
export function apiErrorCode(err: unknown): string;
export function releaseRouteUnavailable(err: unknown): boolean;
export function normalizeReleaseRoster(raw: unknown): { rows: ReleaseRosterRow[]; malformedCount: number } | null;
export function normalizeReleaseOutcome(raw: unknown, rows?: ReleaseRosterRow[]): ReleaseOutcome | null;
export function normalizeFinalBands(raw: unknown): Partial<Record<ScoreSkill, number>> | null;
export function normalizeAnalysis(raw: unknown): ExamAnalysis | null;
export function buildLegacyMockRedirectTarget(
  kind: 'mock-exams' | 'mock-live' | 'mock-reviews',
  rawParams?: Record<string, string | string[] | undefined>,
): string | null;
