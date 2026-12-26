export const FIRST_TOUCH_STORAGE_KEY: 'aver.ft';
export const VISITOR_ID_STORAGE_KEY: 'aver.vid';
export const ATTRIBUTION_TTL_MS: number;
export const ALLOWED_UTM_KEYS: readonly string[];

export type FirstTouch = {
  utm: Record<string, string> | null;
  ref_host: string;
  at: string;
};

export function isAdminPath(pathname: unknown): boolean;
export function sanitizeUtmValue(raw: unknown): string;
export function sanitizeUtmMap(raw: unknown): Record<string, string> | null;
export function extractReferrerHost(raw: unknown): string;
export function readStoredFirstTouch(storage: Pick<Storage, 'getItem'> | null | undefined, now?: number): FirstTouch | null;
export function buildEnrollOrderCreatedPayload(
  productSlug: string,
  storage: Pick<Storage, 'getItem'> | null | undefined,
  now?: number,
): { event_name: 'enroll_order_created'; event_data: { product_slug: string; first_touch: FirstTouch | null } } | null;
export function sendEnrollOrderCreated(productSlug: string, win?: Window): void;
