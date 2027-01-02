export type OnlineSkillCourse = {
  slug: string | null;
  canRenew: boolean;
  renewOrderCode: string | null;
  renewCredits: number | null;
  nextStartsAt?: string | null;
  nextCredits?: number | null;
};
export function onlineCoursesWithSkill(raw: unknown, skill: string, now?: number): Record<string, unknown>[];
export function selectOnlineSkillCourse(raw: unknown, skill: string, now?: number): OnlineSkillCourse | null;
export function selectExpiredSkillCourse(raw: unknown, skill: string): OnlineSkillCourse | null;
export function courseRenewHref(
  course: { renewOrderCode: string | null } | null | undefined,
  resolve: (href: string) => string | null,
): string | null;

export type CourseRenewAction = { kind: 'order' | 'renew'; href: string };
export const COURSE_RENEW_COPY: Readonly<{ orderNote: string; orderAction: string; closedNote: string }>;
export function courseRenewAction(
  course: { renewOrderCode: string | null; canRenew: boolean } | null | undefined,
  resolve: (href: string) => string | null,
  renewHref?: () => string | null,
): CourseRenewAction | null;
export function onlineSkillRenewOrder(raw: unknown, skill: string): string | null;
