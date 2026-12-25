export type SkillFacts = { done: string; result: string | null; warning?: string; studyDays?: number };
export function weekLine(studyDays: unknown, me: unknown): string | null;
export function speakingRow(raw: unknown): SkillFacts | null;
export function writingRow(raw: unknown): SkillFacts | null;
export function listeningRow(raw: unknown): SkillFacts | null;
export function readingRow(raw: unknown): SkillFacts | null;
export function vocabRow(raw: unknown): SkillFacts | null;
export function grammarRow(raw: unknown): SkillFacts | null;
export type MockOverallFacts = {
  sittingId: string | null;
  overall: number;
  summary: string;
  goalNote: string | null;
};
export function mockOverallLine(sittings: unknown, me?: unknown): MockOverallFacts | null;
export function goalFromMe(me: unknown): { band: string; examDate: string };
export function isFeatureDisabled(error: unknown): boolean;
export function isContentExpired(error: unknown): boolean;
