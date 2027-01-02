export type ConvertMemberState = 'to_convert' | 'already_metered' | 'no_account';

export type ConvertClassProduct = {
  id: string;
  title: string | null;
};

export type ConvertClassMember = {
  user_id: string | null;
  display_name: string | null;
  state: ConvertMemberState;
  expires_at: string | null;
};

export type ConvertClassPreview = {
  cohort: { id: string; name: string | null; course_code: string | null };
  product: ConvertClassProduct | null;
  products: ConvertClassProduct[];
  suggested_credits: number | null;
  members: ConvertClassMember[];
  counts: Record<ConvertMemberState, number>;
};

export type ConvertClassBody = {
  cohort_id: string;
  credits_per_member: number;
  request_key: string;
  product_id?: string;
};

export type ConvertClassReply = {
  status: 'converted' | 'replay';
  converted: Array<{ user_id: string; entitlement_id: string; expires_at: string | null; balance: number }>;
  skipped: Array<{ user_id: string | null; reason: string }>;
};

export type ConvertClassOutcome = {
  status: 'converted' | 'replay';
  creditsPerMember: number;
  converted: Array<{ userId: string; name: string; balance: number | null; expiresAt: string | null }>;
  skipped: Array<{ key: string; userId: string | null; name: string; reason: string; reasonLabel: string }>;
  summaryText: string;
};

export type ConvertErrorView = {
  kind: 'cooloff' | 'step_up' | 'refused' | 'uncertain';
  canRetry: boolean;
  message: string;
};

export declare const CONVERT_CREDITS_MIN: number;
export declare const CONVERT_CREDITS_MAX: number;
export declare const CONVERT_NO_ACCOUNT_LABEL: string;
export declare const CONVERT_UNCERTAIN_RETRY_MESSAGE: string;
export declare const CONVERT_EFFECT_NOTE: string;
export declare const CONVERT_ROSTER_CHANGED_MESSAGE: string;
export declare const CONVERT_RECHECK_FAILED_MESSAGE: string;
export declare const CONVERT_ALREADY_METERED_EMPTY: string;
export declare function convertStateLabel(state: unknown): string;
export declare function convertSkippedReasonLabel(reason: unknown): string;
export declare function convertCountsLine(counts: Partial<Record<ConvertMemberState, number>> | null | undefined): string;
export declare function convertBannerLine(toConvertCount: number): string;
export declare function sameConvertAudience(
  before: ConvertClassPreview | null | undefined,
  after: ConvertClassPreview | null | undefined,
): boolean;
export declare function validateConvertDraft(
  draft: { credits: string; productId?: string },
  context: { preview: ConvertClassPreview | null; cohortId: string; requestKey: string },
): { ok: true; body: ConvertClassBody; credits: number; toConvert: number } | { ok: false; error: string };
export declare function convertErrorView(caught: unknown): ConvertErrorView;
export declare function buildConvertOutcome(
  reply: ConvertClassReply,
  preview: ConvertClassPreview | null,
  creditsPerMember: number,
): ConvertClassOutcome;
