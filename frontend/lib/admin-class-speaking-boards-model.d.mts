export type SpeakingDailyCellState = 'done' | 'late' | 'missing' | 'pending' | 'none';
export type SpeakingFlagSeverity = 'high' | 'medium';

export type SpeakingDailyTask = {
  id: string;
  title: string;
  day: string;
  due_at: string | null;
};

export type SpeakingDailyCell = {
  state: SpeakingDailyCellState;
  score: number | null;
  session_id: string | null;
  reason?: 'left' | 'no-account' | null;
};

export type SpeakingDailyStudentRow = {
  student_id: string;
  name: string;
  student_code: string | null;
  activated: boolean;
  cells: SpeakingDailyCell[];
  done: number;
  missing: number;
  streak: number;
  avg_band: number | null;
};

export type SpeakingDailyPayload = {
  tasks: SpeakingDailyTask[];
  students: SpeakingDailyStudentRow[];
  assignment_count: number;
  stale: boolean;
};

export type SpeakingFlag = {
  code: string;
  severity: SpeakingFlagSeverity;
  label: string;
  why: string;
  action: string | null;
};

export type SpeakingPerformanceRow = {
  student_id: string;
  name: string;
  student_code: string | null;
  activated: boolean;
  assigned: number;
  submitted: number;
  late: number;
  missing: number;
  bands: number[];
  latest_band: number | null;
  avg_band: number | null;
  student_flags: SpeakingFlag[];
  work_flags: SpeakingFlag[];
  flag_level: SpeakingFlagSeverity | null;
};

export type SpeakingPerformancePayload = {
  items: SpeakingPerformanceRow[];
  assignment_count: number;
  kinds: string[];
  stale: boolean;
};

export type SpeakingDayGroup = {
  day: string;
  label: string;
  tasks: SpeakingDailyTask[];
};

export const SPEAKING_DAILY_DAYS_OPTIONS: readonly number[];
export const SPEAKING_CELL_STATES: readonly SpeakingDailyCellState[];
export function defaultSpeakingDailyDays(viewportWidth?: number): 7 | 21;
export function speakingSessionHref(sessionId: string | null | undefined): string | null;
export function formatDayShort(day: string): string;
export function formatTaskTooltip(task: SpeakingDailyTask): string;
export function groupTasksByDay(tasks: SpeakingDailyTask[]): SpeakingDayGroup[];
export function normalizeSpeakingDailyPayload(raw: unknown): SpeakingDailyPayload | null;
export function normalizeSpeakingPerformancePayload(raw: unknown): SpeakingPerformancePayload | null;
