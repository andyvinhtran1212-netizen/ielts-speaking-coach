import type { BreadcrumbItem } from '@/components/ui/breadcrumb';
import type { ListeningSourceCollectionWire } from './listening-source-collection-api';

export type SkillProgramStage = 'all' | 'short' | 'skill' | 'vocab' | 'mock';
export type DayCellStatus = 'done' | 'today' | 'open' | 'res' | 'new';

export interface SkillProgramDayItem {
  day: number;
  published: boolean;
  title: string;
  lang: 'en' | 'vi';
  stage: Exclude<SkillProgramStage, 'all'>;
  stageLabel: string;
  rawStatus: Exclude<DayCellStatus, 'today'>;
  status: DayCellStatus;
  stateLabel: string;
  meta: string;
  href: string | null;
  formCount: number;
  completedFormCount: number;
  inProgressFormCount: number;
  sourcePositionCount: number;
  sourceOnlyCount: number;
  ariaLabel: string;
  visible: boolean;
}

export interface SkillProgramWeek {
  week: number;
  label: string;
  range: string;
  summary: string;
  allDone: boolean;
  hasToday: boolean;
  isOpen: boolean;
  canFold: boolean;
  days: SkillProgramDayItem[];
}

export interface SkillProgram80DaysModel {
  partialData: boolean;
  stage: SkillProgramStage;
  counts: { done: number; open: number; remaining: number; res: number };
  todayCard: SkillProgramDayItem | null;
  incompleteDays: Array<{ day: number; title: string; meta: string; href: string | null; lang: 'en' | 'vi' }>;
  days: SkillProgramDayItem[];
  weeks: SkillProgramWeek[];
}

export type SkillProgramRouteKind =
  | '80-days'
  | '80-day'
  | 'listening-general'
  | 'listening-ielts'
  | 'listening-lesson'
  | 'listening-skills'
  | 'reading-skill'
  | 'reading-skill-detail';

export const SKILL_PROGRAM_STAGES: ReadonlyArray<{ key: SkillProgramStage; label: string }>;
export const PREVIEW_WEEK1_DAYS: ReadonlyArray<{ day: number; title: string }>;

export function stageFromSourceGroup(group?: string | null): SkillProgramStage;
export function sourceGroupFromStage(stage?: SkillProgramStage | string | null): string;
export function stageOfDay(dayNumber: number, group?: string): Exclude<SkillProgramStage, 'all'>;
export function classify80Day(row: unknown): Exclude<DayCellStatus, 'today'>;
export function normalize80DaysCollection(
  payload: ListeningSourceCollectionWire | null | undefined,
  options?: {
    stage?: SkillProgramStage;
    openWeeks?: Record<number, boolean>;
    context?: { group: string; query: string };
  },
): SkillProgram80DaysModel;
export function skillProgramRouteMeta(
  kind: SkillProgramRouteKind,
  opts?: { day?: number; lessonId?: string; origin?: 'general' | 'ielts' | 'lessons'; slug?: string },
): { crumbs: BreadcrumbItem[]; classicHref: string; eyebrow?: string; title?: string };
