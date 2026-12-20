import type { CourseProductWire, ReviewMode } from './admin-practice-grant-model.mjs';

export declare const ONLINE_GRANT_DAYS_MAX: number;
export declare const ONLINE_GRANT_CREDITS_MAX: number;
export declare const ONLINE_GRANT_REASON_MIN: number;
export declare const ONLINE_GRANT_REASON_MAX: number;
export declare const CREDIT_STEP_UP_THRESHOLD: number;
export declare const ONLINE_GRANT_UNCERTAIN_COPY: string;

export type GrantableProductWire = CourseProductWire & { ai_credits?: number | null };
export type GrantableProduct = {
  id: string;
  slug: string | null;
  title: string;
  label: string;
  days: number | null;
  credits: number | null;
  reviewMode: ReviewMode;
};
export type OnlineGrantDraft = { productId: string; days: string; credits: string; reason: string };
export type AccessHoldingItem = { entitlement_id?: string | null; state?: string | null; product_slug?: string | null };
export type OnlineGrantBody = {
  user_id: string;
  product_id: string;
  days: number;
  credits: number;
  review_mode: ReviewMode;
  reason: string;
  request_key: string;
};
export type OnlineGrantCheck =
  | { ok: false; error: string }
  | {
    ok: true;
    product: GrantableProduct;
    duplicateCount: number;
    stepUp: boolean;
    confirmText: string[];
    body: OnlineGrantBody;
  };
export type OnlineGrantOutcome = { kind: 'granted' | 'replay' | 'uncertain'; text: string };
export type OnlineGrantErrorView = {
  kind: 'cooloff' | 'step_up' | 'refused' | 'uncertain';
  canRetry: boolean;
  message: string;
};

export declare function containsContact(text: string | null | undefined): boolean;
export declare function grantableProducts(products: GrantableProductWire[] | null | undefined): GrantableProduct[];
export declare function productDefaults(product: GrantableProduct | null | undefined): { days: string; credits: string };
export declare function activeSameProduct(items: AccessHoldingItem[] | null | undefined, product: GrantableProduct | null | undefined): number;
export declare function needsStepUp(credits: number | string): boolean;
export declare function validateOnlineGrant(
  draft: OnlineGrantDraft,
  products: GrantableProduct[],
  options: { userId: string; learnerName?: string; requestKey: string; accessItems?: AccessHoldingItem[] | null },
): OnlineGrantCheck;
export declare function onlineGrantOutcome(
  reply: { status?: string; entitlement?: unknown } | null | undefined,
  title: string,
  learnerName?: string,
): OnlineGrantOutcome;
export declare function onlineGrantErrorView(caught: unknown): OnlineGrantErrorView;
export type ReadyGrant = Extract<OnlineGrantCheck, { ok: true }>;
export type PendingGrant = { ready: ReadyGrant; baseline: number };
export declare const RESUMED_GRANT_COPY: string;
export declare const DISCARD_GRANT_CONFIRM_LABEL: string;
export declare function pendingGrant(ready: ReadyGrant, accessItems: AccessHoldingItem[] | null | undefined): PendingGrant;
export declare function grantMaybeLanded(pending: PendingGrant | null | undefined, accessItems: AccessHoldingItem[] | null | undefined): boolean;
export declare function pendingGrantText(pending: PendingGrant | null | undefined, accessItems?: AccessHoldingItem[] | null): string;
type HoldStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export declare function loadHeldGrant(storage: HoldStorage | null | undefined, userId: string | null | undefined): PendingGrant | null;
export declare function saveHeldGrant(storage: HoldStorage | null | undefined, userId: string | null | undefined, pending: PendingGrant | null): boolean;
export declare function readHeldGrant(storage: HoldStorage | null | undefined, userId: string | null | undefined): PendingGrant | null;
export declare function writeHeldGrant(storage: HoldStorage | null | undefined, userId: string | null | undefined, pending: PendingGrant | null): boolean;
export declare function subscribeHeldGrants(listener: () => void): () => void;
export declare function heldGrantPersisted(userId: string): boolean;
export declare function resetLiveHeldGrants(): void;
export declare const HELD_GRANT_NOT_SAVED_TEXT: string;
