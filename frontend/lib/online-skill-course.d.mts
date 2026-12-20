export type OnlineSkillCourse = {
  canRenew: boolean;
  renewOrderCode: string | null;
  renewCredits: number | null;
};
export function onlineCoursesWithSkill(raw: unknown, skill: string, now?: number): Record<string, unknown>[];
export function selectOnlineSkillCourse(raw: unknown, skill: string, now?: number): OnlineSkillCourse | null;
export function courseRenewHref(
  course: { renewOrderCode: string | null } | null | undefined,
  resolve: (href: string) => string | null,
): string | null;
