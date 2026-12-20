// Khoá online (mục 347): G04 product list and edit, routers/admin_commerce.py.
// The routes declare no response model, so the reply shape is typed here from
// `_PRODUCT_COLUMNS` + the two counts of `_product_views`; the PATCH body uses
// the generated `ProductPatch` schema.
import type { components } from '@/types/api';

export type ProductPatchBody = components['schemas']['ProductPatch'];
type Presentation = components['schemas']['Presentation'];

export type AdminCourseProduct = {
  id: string;
  course_id: string;
  slug: string;
  kind: 'online' | 'class' | 'repractice';
  title: string;
  short_title: string | null;
  summary: string | null;
  status: 'draft' | 'coming_soon' | 'open' | 'closed';
  is_public: boolean;
  tuition_vnd: number | null;
  access_days: number | null;
  ai_credits: number;
  credit_valid_days: number | null;
  features: string[];
  review_mode: 'ai_instant' | 'teacher_review';
  display_order: number;
  expected_open_on: string | null;
  presentation: Presentation;
  archived_at: string | null;
  updated_at?: string | null;
  open_orders: number;
  active_learners: number;
};

export function listCourseProducts(includeArchived: boolean) {
  return window.api.getWith<{ items: AdminCourseProduct[] }>(
    `/admin/course-products${includeArchived ? '?include_archived=true' : ''}`);
}

/** One product as the server holds it now. There is no single-product GET, so this reads the full list (archived included). */
export async function fetchCourseProduct(productId: string) {
  const out = await listCourseProducts(true);
  return (out.items ?? []).find((p) => String(p.id) === productId) ?? null;
}

export function patchCourseProduct(productId: string, body: ProductPatchBody) {
  return window.api.patch<{ product: AdminCourseProduct }>(
    `/admin/course-products/${encodeURIComponent(productId)}`, body);
}
