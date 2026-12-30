export const START_BANDS: readonly string[];
export function startRedirect(me: { onboarding_completed?: unknown; learner_v2_enabled?: unknown } | null, next: unknown): string | null;
export function hasActiveOnlineCourse(payload: unknown): boolean;
export function hasClass(payload: unknown): boolean;
export function startingPoint(facts: { online: boolean; inClass: boolean }): 'class' | 'online' | 'none';
export function isGoalDate(value: string, nowMs?: number): boolean;
export function shownGoalDate(saved: string | null | undefined, nowMs?: number): string;
export function bandOptions(savedBand: string, emptyLabel: string | null): { value: string; label: string }[];
export function goalPayload(
  goal: { band: string; examDate: string },
  saved?: { band: string; examDate: string },
): { target_band?: number; exam_date?: string | null };
