// LEGACY-CLASS-CONVERT-1 (mục 642 · D-770, G09-T43):
// API client for the legacy-class credit conversion routes (already shipped in admin_commerce.py).
// POST uses window.api.post so 403 step_up_required triggers AdminAccessGate's shared TOTP modal.
import { getBrowserJson } from '@/lib/browser-api';
import type {
  ConvertClassBody,
  ConvertClassPreview,
  ConvertClassReply,
} from '@/lib/admin-class-convert-model.mjs';

export function getConvertClassPreview(cohortId: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ cohort_id: cohortId });
  return getBrowserJson('/admin/credits/convert-class/preview', query, signal) as unknown as Promise<ConvertClassPreview>;
}

export function getConvertClassPending(signal?: AbortSignal) {
  return getBrowserJson('/admin/credits/convert-class/pending', undefined, signal);
}

export function postConvertClass(body: ConvertClassBody) {
  return window.api.post<ConvertClassReply>('/admin/credits/convert-class', body);
}

export function newConvertClassRequestKey() {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
      (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16));
}
