import type { AdminCourseProduct, ProductPatchBody } from './admin-course-products-api';

export type Option = { value: string; label: string };
export declare const FEATURES: readonly Option[];
export declare const FEATURES_MAX: number;
export declare const STATUSES: readonly Option[];
export declare const KINDS: Readonly<Record<string, string>>;
export declare const REVIEW_MODES: Readonly<Record<string, string>>;
export declare const NOT_NULL: readonly string[];
export declare const EDITABLE: readonly string[];
export declare const LIMITS: Readonly<Record<'title' | 'short_title' | 'summary' | 'level' | 'tuition_max' | 'days_max' | 'credits_max' | 'order_abs', number>>;

export declare function statusLabel(status: string | null | undefined): string;
export declare function vnd(amount: number | null | undefined): string;

export type ProductRow = {
  id: string;
  title: string;
  sub: string;
  kind: string;
  status: string;
  statusValue: string;
  archived: boolean;
  isPublic: boolean;
  tuition: string;
  days: string;
  credits: string;
  openOrders: number;
  activeLearners: number;
};
export declare function productRows(items: AdminCourseProduct[] | null | undefined): ProductRow[];

export type ProductForm = {
  title: string;
  short_title: string;
  summary: string;
  status: string;
  is_public: boolean;
  tuition_vnd: string;
  access_days: string;
  ai_credits: string;
  credit_valid_days: string;
  features: string[];
  display_order: string;
  expected_open_on: string;
  level_from: string;
  level_to: string;
};
export declare function formFromProduct(product: AdminCourseProduct): ProductForm;

export type ProductChange = { field: string; label: string; before: string; after: string };
export declare function formChanged(product: AdminCourseProduct, form: ProductForm): boolean;
export declare function buildPatch(product: AdminCourseProduct, form: ProductForm):
  | { ok: true; body: ProductPatchBody; changes: ProductChange[] }
  | { ok: false; errors: Record<string, string> };

export type ConfirmNote = { kind: 'warning' | 'info'; text: string };
export declare function confirmNotes(product: AdminCourseProduct, body: ProductPatchBody): ConfirmNote[];
export declare function isStale(loaded: AdminCourseProduct | null, current: AdminCourseProduct | null): boolean;
export declare function errorCode(caught: unknown): string | null;
export declare function patchApplied(body: ProductPatchBody, current: AdminCourseProduct | null): boolean;
export declare function isDefinitiveRefusal(caught: unknown): boolean;
export declare function featureRemovalBlocked(product: AdminCourseProduct | null, features: string[]): string | null;
