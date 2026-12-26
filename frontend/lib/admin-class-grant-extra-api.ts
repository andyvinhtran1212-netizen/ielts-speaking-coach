// ADMINIA-0074 G09-T29 / FR-09-054 / D-279 (ADMIN-EXTEND-GRANT-EXTRA-1 part 2):
// POST /admin/credits/grant-extra for a cohort (whole class or selected members).
// Uses window.api.post so 403 step_up_required triggers AdminAccessGate's shared
// TOTP prompt (aver:admin-step-up-required) and resends with the exact same body.
import type { components } from '@/types/api';

export type GrantExtraBody = components['schemas']['GrantExtra'];

export type GrantExtraGrantedItem = {
  user_id: string;
  entitlement_id: string;
  balance: number;
};

export type GrantExtraSkippedItem = {
  user_id: string;
  reason: string;
};

export type GrantExtraReply = {
  granted: GrantExtraGrantedItem[];
  skipped: GrantExtraSkippedItem[];
};

export function postGrantExtra(body: GrantExtraBody) {
  return window.api.post<GrantExtraReply>('/admin/credits/grant-extra', body);
}

export function newGrantExtraRequestKey() {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
      (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16));
}
