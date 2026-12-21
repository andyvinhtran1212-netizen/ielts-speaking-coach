import type { components } from '@/types/api';

type ExamCreate = components['schemas']['ExamCreate'];
type Built<T> = { ok: true; value: T } | { ok: false; error: string };

export type DuplicateInput = { code: string; title: string; startsAt?: string; openFrom?: string; openUntil?: string };

export function duplicateTitle(raw: unknown): string;
export function duplicateDateFields(raw: unknown, audiencesEnabled: boolean): 'starts_at' | 'window';
export function buildDuplicateBody(raw: unknown, input: DuplicateInput, audiencesEnabled: boolean): Built<Partial<ExamCreate> & Pick<ExamCreate, 'code' | 'title'>>;
export function settingLabel(key: string): string;
export function missingSettings(body: Record<string, unknown>, row: Record<string, unknown> | null | undefined): string[];
export function missingSettingsPatch(body: Record<string, unknown>, missing: string[]): Record<string, unknown>;
