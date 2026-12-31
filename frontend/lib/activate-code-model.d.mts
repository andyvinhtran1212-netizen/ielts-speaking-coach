export const PENDING_ACTIVATE_CODE_KEY: string;
export const PENDING_ACTIVATE_TTL_MS: number;
export const ACTIVATE_PATH: '/activate';

export const ACTIVATE_MESSAGES: Readonly<{
  empty: string;
  sixDigits: string;
  invalidChars: string;
  rateLimited: string;
  previewUnavailable: string;
  unavailable: string;
  uncertain: string;
  promoteIncomplete: string;
  alreadyHasCourse: string;
  alreadyUsedByYou: string;
  codeUnusable: string;
  emptyGrants: string;
  noAiCredits: string;
}>;

export type ActivateValidationResult =
  | { ok: true; code: string }
  | { ok: false; reason: 'empty' | 'six_digits' | 'invalid_chars'; message: string };

export type ActivateErrorKind =
  | 'unauthorized'
  | 'rate_limited'
  | 'unavailable'
  | 'promote_incomplete'
  | 'already_has_course'
  | 'already_used_by_you'
  | 'code_unusable'
  | 'uncertain'
  | 'other';

export type ParsedActivateError = {
  kind: ActivateErrorKind;
  code: string | null;
  message: string;
};

export type ActivateGrantRow = {
  key: string;
  label: string;
  value: string;
};

export type ActivatePreviewGrants = {
  kind?: string | null;
  course_label?: string | null;
  cohort_label?: string | null;
  days?: number | null;
  expires_on?: string | null;
  ai_credits?: number | null;
  code_expires_on?: string | null;
};

export type DescribedGrants = {
  emptyAll: boolean;
  message: string | null;
  rows: ActivateGrantRow[];
};

export function formatAccessCodeInput(value: unknown): string;
export function normalizeTypingAccessCode(value: unknown): string;
export function validateActivateCode(value: unknown): ActivateValidationResult;
export function extractHashCode(hash: string | null | undefined): string | null;
export function stripCodeFromHash(hash: string | null | undefined): string;
export function savePendingActivateCode(code: string, storage?: Storage | null, now?: number): boolean;
export function takePendingActivateCode(storage?: Storage | null, now?: number): string | null;
export function clearPendingActivateCode(storage?: Storage | null): void;
export function activateNextDestination(profile: { isActive?: boolean } | null | undefined, next?: string | null): '/activate' | null;
export function parseActivateError(status: number, payload: unknown): ParsedActivateError;
export function describeGrantRows(grants: ActivatePreviewGrants | null | undefined): DescribedGrants;
export function postActivationDestination(profile: { onboardingCompleted?: boolean; learnerV2?: boolean } | null | undefined): string;
