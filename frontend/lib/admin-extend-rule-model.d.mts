export type ExtendEventWire = {
  entitlement_id?: string | null;
  action?: string | null;
  reason?: string | null;
  at?: string | null;
  request_key?: string | null;
};
export type ExtendHistory = { count: number; lastAt: string | null; lastReason: string | null };
export declare const BUYER_EXTEND_DAYS_MAX: number;
export declare const BUYER_EXTEND_TIMES_MAX: number;
export declare function extendDefaultDays(kind: string | null | undefined): number;
export declare function extendHistory(events: readonly ExtendEventWire[] | null | undefined, entitlementId: string | null | undefined): ExtendHistory;
export declare function extendCountText(history: ExtendHistory | null | undefined): string | null;
export declare function extendRuleWarnings(input: { kind: string | null | undefined; days: string | number; history: ExtendHistory | null | undefined }): string[];
export declare function extendCreditNote(days: string | number, carryBalance: number | null | undefined): string;
export type UnconfirmedExtend = { entitlementId: string; days: number | null; count: number; expiresAt: string | null; token: string | null; requestKey?: string | null; reason?: string | null };
export declare const UNCONFIRMED_CONFIRM_LABEL: string;
export declare function unconfirmedExtend(input: {
  entitlementId: string; days: number | string | null; history: ExtendHistory | null | undefined; expiresAt: string | null | undefined;
  token?: string | null; requestKey?: string | null; reason?: string | null;
}): UnconfirmedExtend;
export declare function reconcileExtend(
  pending: UnconfirmedExtend | null | undefined,
  now: { history: ExtendHistory | null | undefined; expiresAt: string | null | undefined; events?: readonly ExtendEventWire[] | null },
): 'landed' | 'unconfirmed';
export declare function unconfirmedExtendText(pending: UnconfirmedExtend | null | undefined): string;
type UnconfirmedStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export declare function loadUnconfirmedExtends(storage: UnconfirmedStorage | null | undefined, userId: string | null | undefined): Record<string, UnconfirmedExtend>;
export declare function saveUnconfirmedExtends(storage: UnconfirmedStorage | null | undefined, userId: string | null | undefined, byId: Record<string, UnconfirmedExtend> | null): boolean;
export declare function readUnconfirmedExtends(storage: UnconfirmedStorage | null | undefined, userId: string | null | undefined): Record<string, UnconfirmedExtend>;
export declare function writeUnconfirmedExtends(storage: UnconfirmedStorage | null | undefined, userId: string | null | undefined, byId: Record<string, UnconfirmedExtend> | null): boolean;
export declare function unconfirmedPersisted(userId: string): boolean;
export declare function resetLiveUnconfirmed(): void;
export declare const UNCONFIRMED_NOT_SAVED_TEXT: string;
