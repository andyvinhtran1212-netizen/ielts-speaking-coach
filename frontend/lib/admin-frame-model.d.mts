import type { StaffNavGroup, StaffRoleSwitch } from '@/components/ui/shell/staff-nav';

export type InstructorTab = 'today' | 'classes' | 'students' | 'assign' | 'grading';

export const ADMIN_FRAME_V2_BODY_CLASS: 'av-admin-frame-v2';
export const INSTRUCTOR_ATTENTION_UPDATED_EVENT: 'aver:instructor-attention-updated';
export const ADMIN_SWITCH_TO: readonly StaffRoleSwitch[];
export const INSTRUCTOR_SWITCH_TO: readonly StaffRoleSwitch[];
export const INSTRUCTOR_ADMIN_SWITCH_TO: readonly StaffRoleSwitch[];
export const INSTRUCTOR_TABS: readonly InstructorTab[];
export const HIDDEN_IMPORT_COPY: {
  readonly title: string;
  readonly body: string;
  readonly open: string;
  readonly back: string;
};

export function instructorSwitchTo(profileRole: string | null | undefined): readonly StaffRoleSwitch[];
export function hiddenImportKey(pattern: string): string;
export function hiddenImportPattern(pathname: string): string | null;
export function hiddenImportBack(pattern: string): string;
export function hiddenImportEvent(pattern: string): { event_name: string; event_data: { route: string } };
export function attentionCounts(body: unknown): Record<string, number | null>;
export function adminStaffNav(counts?: Record<string, number | null>): StaffNavGroup[];
export function adminCurrentHref(pathname: string, search?: string): string | null;
export type AsInstructorScope = { ok: boolean; target: string | null; reason: 'multiple' | 'empty' | null };
export function parseAsInstructorScope(search?: string): AsInstructorScope;
export function readSingleAsInstructor(search?: string): string | null;
export function hasMultipleAsInstructor(search?: string): boolean;
export function instructorGradingCount(counts?: Record<string, number | null>): number | null;
export function appendAsInstructor(href: string, asInstructor?: string | null): string;
export function instructorTabFromSearch(search?: string, defaultTab?: InstructorTab): InstructorTab;
export function instructorTabHref(tab: InstructorTab, search?: string): string;
export function instructorAttentionEndpoint(search?: string): string | null;
export function instructorStaffNav(counts?: Record<string, number | null>, search?: string): StaffNavGroup[];
export function instructorCurrentHref(pathname: string, search?: string): string | null;
export function isEmbedSearch(search?: string): boolean;
export function initialsOf(name: string): string;
