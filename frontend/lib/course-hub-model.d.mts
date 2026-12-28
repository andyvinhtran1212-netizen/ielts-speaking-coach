export type CourseOnlineRow = {
  code: string; slug: string | null; slugs: string[]; title: string; expired: boolean;
  startsAt?: string | null; daysLeft: number | null;
  canRenew: boolean; renewOrderCode: string | null;
  progress: { done: number; total: number } | null; creditsLeft: number | null;
  nextStartsAt?: string | null; nextCredits?: number | null;
};
export type CourseOther = { slug: string; title: string; comingSoon: boolean };
export type CourseClass = {
  name: string | null; teacher: string | null; courseTitle: string | null;
};
export type CourseHub = {
  online: CourseOnlineRow[];
  others: CourseOther[];
  klass: CourseClass | null;
  granted: Array<{ code: string; title: string }>;
  assignedOpen: number;
  hasClass: boolean;
  selected: string | null;
  degraded: Set<string>;
};
export type CourseLesson = { code: string; no: number | null; title: string; state: string; gate: string | null };
export type CourseLessons = {
  comingSoon: boolean;
  stages: Array<{ no: number | null; title: string | null; lessons: CourseLesson[] }>;
};

export function normalizeCourse(value: unknown): CourseHub | null;
export function mergeCourse(shown: CourseHub, fresh: CourseHub): CourseHub;
export const COURSES_TAB_HREF: string;
export function shouldRedirectToAssigned(course: CourseHub, requested?: string | null, view?: string | null): boolean;
export function assignedCardLabel(count: number): string;
export function isFutureOnlineRow(row: CourseOnlineRow, nowMs?: number): boolean;
export function onlineMeta(row: CourseOnlineRow, nowMs?: number): string;
export function onlineNextTermLine(row: CourseOnlineRow, nowMs?: number): string | null;
export function classMeta(klass: CourseClass): string;
export function selectedCourse(course: CourseHub, requested: string | null, requestedProduct?: string | null): string | null;
export function lessonStateCopy(state: string): string | null;
export function normalizeLessons(value: unknown): CourseLessons | null;
export function lessonsFailure(caught: unknown): 'expired' | 'soon' | 'error';
export declare const LESSONS_HASH: '#bai-hoc';
