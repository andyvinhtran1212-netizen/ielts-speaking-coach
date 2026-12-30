export type Skill = 'speaking' | 'writing' | 'listening' | 'reading';
export type SkillHubBlock = 'credits' | 'resume' | 'suggestions' | 'catalog' | 'history';
export type SkillHubCredits = {
  total: number;
  skillTotal?: number | null;
  metering: 'metered' | 'not_metered' | 'unknown';
};
export type SkillHubResume = {
  kind: string; title: string; state: string; href: string; updatedAt: string | null;
  classDueAt: string | null; classClosed: boolean | null;
};
export type SkillHubStarterSession = { mode: 'practice'; part: 1 | 2 | 3; topic: string };
export type SkillHubStarter = {
  title: string; meta: string | null; usesCredit: boolean; href: string; sessionParams: SkillHubStarterSession | null;
};
export type SkillHubSuggestion = { kind: string; title: string; why: string; href: string };
export type SkillHubGroup = { group: string; label: string; count: number | null; done: number | null; href: string };
export type SkillHubResult = { band: number | null; correct: number | null; total: number | null; pending: boolean; state?: 'failed' | 'not_graded' | null };
export type SkillHubHistory = {
  submittedAt: string | null; title: string; kind: string; source: string; result: SkillHubResult; href: string | null;
};
export type SkillHub = {
  skill: Skill;
  credits: SkillHubCredits | null;
  resume: SkillHubResume[];
  starter: SkillHubStarter | null;
  suggestions: SkillHubSuggestion[];
  catalog: SkillHubGroup[];
  catalogHref: string | null;
  history: SkillHubHistory[];
  historyHref: string | null;
  blocked: boolean;
  degraded: Set<SkillHubBlock>;
};

export const SKILLS: readonly Skill[];
export const SKILL_LABELS: Readonly<Record<Skill, string>>;
export const SKILL_HUB_HREFS: Readonly<Record<Skill, string>>;
export function normalizeSkillHub(raw: unknown, skill: Skill): SkillHub | null;
export function creditsEmpty(credits: SkillHubCredits | null): boolean;
export type SkillHubCreditsLine =
  | { kind: 'count' | 'empty'; total: number }
  | { kind: 'not_metered'; total: null };
export function creditsLine(credits: SkillHubCredits | null | undefined, skill: Skill): SkillHubCreditsLine | null;
export function sourceCopy(source: string): string;
export function resultCopy(result: SkillHubResult | null): string;
export function vnDateCopy(value: unknown): string | null;
export function catalogMetaCopy(group: SkillHubGroup): string;
/** The v2 screens behind /speaking and /writing/dashboard, besides the hub. */
export type SkillSubScreen =
  | 'writing-bank' | 'writing-essays'
  | 'speaking-full-test' | 'speaking-topics' | 'speaking-history';
export function skillScreen(
  skill: Skill, search: string | null | undefined, built?: readonly SkillSubScreen[],
): 'hub' | 'classic' | SkillSubScreen;
export function wantsClassicView(search: string): boolean;
export function readingFallbackHref(search: string): string;
export function hrefPath(href: string): string;
