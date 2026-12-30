export type TodayState = 'learning' | 'first_day' | 'order_pending' | 'no_course';
export type TodayBanner = 'expiring' | 'expired' | 'out_of_credits' | 'credits_upcoming';
export type TodayResume = {
  kind: 'speaking' | 'reading' | 'listening' | 'dictation' | 'writing';
  title: string; href: string; progress: { done: number; total: number } | null;
  classDueAt: string | null; classClosed: boolean | null;
};
export type TodayResult = { kind: 'writing' | 'speaking'; title: string; href: string; key: string; returnedAt: string };
export type TodayGoal = { targetBand: number; weeksLeft: number | null };
export type TodayCredits = {
  total: number;
  rows: Array<{ kind: 'online' | 'class'; remaining: number }>;
  bySkill?: { writing: number; speaking: number } | null;
  skillTotal?: number | null;
  upcomingBalance: number;
  upcomingFrom: string | null;
};
export type TodayOrder = {
  code: string; status: 'awaiting_transfer' | 'transfer_reported' | 'needs_info';
  productTitle: string | null; supplementBy: string | null;
};
export type TodayAccessItem = {
  kind: string | null;
  state: string | null;
  title: string | null;
  productSlug: string | null;
  expiresAt: string | null;
  daysLeft: number | null;
  canRenew: boolean;
};
export type TodayAccessBannerView = {
  headline: string;
  body: string;
  renewHref: string | null;
};
export type TodayRepeatError = { label: string; count: number; of: number; totalErrors: number; reviewHref: string | null; practiceUnread: boolean };
export type TodayReturningLast = {
  skill: 'speaking' | 'reading' | 'listening' | 'writing';
  title: string;
  reviewHref: string | null;
};
export type TodayReturning = {
  daysAway: number;
  lastDay: string;
  last: TodayReturningLast | null;
};
export type TodayReturningAction =
  | { kind: 'assigned'; label: string; item: unknown }
  | { kind: 'link'; label: string; href: string };
export type TodayNextLesson = {
  courseName: string | null; stageNo: number | null; lessonNo: number | null; lessonCount: number | null;
  title: string; videoSeconds: number | null; practiceItems: number | null; resumeSeconds: number | null; href: string;
};
export type TodayCompletedCourse = {
  courseCode: string | null; courseName: string; lessonCount: number | null; href: string;
};
export type TodayMockExam = {
  title: string;
  href: string;
  state: string;
  closesAt: string | null;
  hasSittingInProgress: boolean;
};
export type Today = {
  name: string;
  state: TodayState;
  hasClass: boolean | null;
  banner: TodayBanner | null;
  nextLesson: TodayNextLesson | null;
  completedCourse: TodayCompletedCourse | null;
  assigned: unknown[];
  dueSoon: number;
  dueLater: number;
  overdueOld: number;
  resume: TodayResume[];
  access: TodayAccessItem[];
  credits: TodayCredits | null;
  orders: TodayOrder[];
  goal: TodayGoal | null;
  newResults: TodayResult[];
  unseenKeys: string[];
  seenCursor: { seen_until: string; seen_key: string } | null;
  repeatError: TodayRepeatError | null;
  returning: TodayReturning | null;
  trialTodayLeft: number | null;
  mockExams: TodayMockExam[];
  degraded: Set<string>;
};
export type CreditRow = { kind: 'online' | 'class' | 'total'; remaining: number; label: string };

export function safePath(value: unknown): string | null;
export function normalizeTodayResume(value: unknown): { resume: TodayResume[]; degraded: boolean } | null;
export function normalizeToday(value: unknown): Today | null;
export function mergeToday(shown: Today, fresh: Today): Today;
export function todayCount(today: Today): number;
export function headingCopy(name: string, count: number): string;
export function todayHeading(today: Today): string;
export function stateUnread(today: Today): boolean;
export function greetingCopy(name: string): string;
export function goalCopy(goal: TodayGoal | null): string | null;
export function lessonActionCopy(lesson: TodayNextLesson): string;
export function minutesCopy(seconds: number | null): string | null;
export function creditRows(credits: TodayCredits | null): CreditRow[];
export function creditTotalLabel(credits: TodayCredits | null | undefined): string | null;
export function hasClassCredits(credits: TodayCredits | null): boolean;
export function orderStatusCopy(status: string): string | null;
export function vnDateCopy(value: unknown): string | null;
export function vnDayMonthCopy(value: unknown): string | null;
export function creditsUpcomingCopy(credits: TodayCredits | null | undefined): string;
export function accessBannerView(today: Today | null | undefined): TodayAccessBannerView | null;
export function resumeKindCopy(kind: string): string;
export function returningNextAction(today: Today | null | undefined): TodayReturningAction;
export function assignedRows<R extends { isMissing?: boolean; assignment?: { dueAt?: string | null } }>(
  rows: Array<R | null>, now?: number,
): Array<{ row: R; overdue: boolean }>;
export function noCourseLead(routes: {
  courses: boolean;
  activate: boolean;
  practice: boolean;
  library: boolean;
}): string | null;
export function hasAssignedWork(today: Today | null | undefined): boolean;
export function emptyDay(today: Today | null | undefined): boolean;
export function emptyDayOnlineOnly(today: Today | null | undefined): boolean;
