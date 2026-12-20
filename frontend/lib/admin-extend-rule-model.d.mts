export type ExtendEventWire = {
  entitlement_id?: string | null;
  action?: string | null;
  reason?: string | null;
  at?: string | null;
};
export type ExtendHistory = { count: number; lastAt: string | null; lastReason: string | null };
export declare const BUYER_EXTEND_DAYS_MAX: number;
export declare const BUYER_EXTEND_TIMES_MAX: number;
export declare function extendDefaultDays(kind: string | null | undefined): number;
export declare function extendHistory(events: readonly ExtendEventWire[] | null | undefined, entitlementId: string | null | undefined): ExtendHistory;
export declare function extendCountText(history: ExtendHistory | null | undefined): string | null;
export declare function extendRuleWarnings(input: { kind: string | null | undefined; days: string | number; history: ExtendHistory | null | undefined }): string[];
export declare function extendCreditNote(days: string | number, carryBalance: number | null | undefined): string;
