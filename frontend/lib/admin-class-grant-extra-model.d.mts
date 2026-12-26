import type { GrantExtraBody, GrantExtraReply } from '@/lib/admin-class-grant-extra-api';

export declare const GRANT_EXTRA_CREDITS_MIN: number;
export declare const GRANT_EXTRA_CREDITS_MAX: number;
export declare const GRANT_EXTRA_REASON_MIN: number;
export declare const GRANT_EXTRA_REASON_MAX: number;
export declare const CREDIT_METERING_NOTE: string;
export declare const GRANT_EXTRA_UNCERTAIN_RETRY_MESSAGE: string;
export declare const GRANT_EXTRA_SKIPPED_REASON_LABELS: Readonly<Record<string, string>>;

export type RosterMemberInput = {
  student_id?: string | null;
  student_code?: string | null;
  name?: string | null;
  user_id?: string | null;
};

export type ActivatedRosterMember = {
  userId: string;
  studentId: string;
  studentCode: string | null;
  name: string;
};

export type GrantExtraMode = 'all' | 'selected';

export type GrantExtraDraft = {
  mode: GrantExtraMode;
  selectedUserIds: string[];
  credits: string | number;
  reason: string;
};

export type GrantExtraValidation =
  | { ok: false; error: string }
  | { ok: true; headCount: number; body: GrantExtraBody; confirmText: string };

export type GrantExtraErrorView = {
  kind: 'cooloff' | 'step_up' | 'refused' | 'uncertain';
  canRetry: boolean;
  message: string;
};

export type GrantExtraOutcome = {
  credits: number;
  granted: { userId: string; name: string; balance: number | null }[];
  skipped: { userId: string; name: string; reason: string; reasonLabel: string }[];
  summaryText: string;
};

export declare function skippedReasonLabel(reason: string | null | undefined): string;
export declare function activatedRosterMembers(members: RosterMemberInput[] | null | undefined): ActivatedRosterMember[];
export declare function validateGrantExtra(
  draft: GrantExtraDraft,
  context: { cohortId: string; cohortName?: string; members?: RosterMemberInput[] | null; requestKey: string },
): GrantExtraValidation;
export declare function grantExtraErrorView(caught: unknown): GrantExtraErrorView;
export declare function buildGrantExtraOutcome(
  reply: GrantExtraReply | null | undefined,
  members: RosterMemberInput[] | null | undefined,
  credits: number,
): GrantExtraOutcome;
