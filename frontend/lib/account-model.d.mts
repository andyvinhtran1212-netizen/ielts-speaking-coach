export type MyCourse = {
  code: string;
  slug: string | null;
  title: string;
  kind: unknown;
  state: unknown;
  startsAt?: string | null;
  expiresAt: string | null;
  daysLeft: number | null;
  canRenew: boolean;
  renewOrderCode: string | null;
  balance: number | null;
  usableFrom: string | null;
  carryBalance: number | null;
  carryExpiresAt: string | null;
};
export type RenewalStartFormatted = {
  dayMonth: string;
  fullDate: string;
  short: string;
  full: string;
  isMidnight: boolean;
};
export type MyCourses = {
  online: MyCourse[];
  classes: MyCourse[];
  total: number | null;
  /** Total 0 with no course that ever carried credits: print no balance. */
  noCreditSource: boolean;
  byKind: { online: number | null; class: number | null };
  bySkill?: { writing: number; speaking: number } | null;
  contentVisibleUntil: string | null;
};
export type CreditRow = { at: string | null; label: string; delta: number | null; balanceAfter: number | null };
export function formatVnDate(iso: unknown): string | null;
export function formatVnDayMonth(iso: unknown): string | null;
export function formatRenewalStart(iso: unknown): RenewalStartFormatted | null;
export function latestExpiredTermByCode<T extends { code: string; expiresAt: string | null; canRenew: boolean }>(rows: T[]): Map<string, T>;
export function normalizeMyCourses(raw: unknown, nowMs?: number): MyCourses | null;
export function courseTimeLine(course: MyCourse, nowMs?: number): string | null;
export function courseCreditsLine(course: MyCourse, nowMs?: number): string | null;
export function carryLine(course: MyCourse): string | null;
export function contentVisibleLine(courses: { contentVisibleUntil: string | null } | null): string | null;
export function creditSkillLine(courses: MyCourses | null | undefined): string | null;
export function creditSourceLines(courses: MyCourses): { key: 'online' | 'class'; label: string; value: number | null }[];
export function normalizeCreditPage(raw: unknown): { items: CreditRow[]; nextCursor: string | null } | null;
export function formatDelta(delta: number | null): string;
export function classesFromClassMe(raw: unknown): { id: string; name: string; course: string | null }[];
export function classMeIncomplete(raw: unknown): boolean;
