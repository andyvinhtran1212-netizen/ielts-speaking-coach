// G04 course access of one learner, read for the profile's revoke rows
// (ADMINIA-0074 FR-046; G09-T14b); the grant form reads access itself. `GET
// /admin/users/{id}/access` (COURSEACCESS-0055, #2571 stack) is not in
// api.d.ts on this base and declares no response model, so it goes through
// window.api with the shape routers/admin_commerce.py returns.
export type AccessItemWire = {
  entitlement_id: string | null;
  product_slug: string | null;
  course_code: string | null;
  title: string | null;
  short_title: string | null;
  kind: string;
  state: string;
  expires_at: string | null;
  /** Credits of this entitlement; `carry_balance` > 0 means credits carried over from an earlier course. */
  credits?: { carry_balance?: number | null } | null;
};

/** One row of `entitlement_events` (grant / extend / revoke), newest first. */
export type EntitlementEventWire = {
  entitlement_id: string;
  action: string | null;
  reason: string | null;
  at: string | null;
};

export function getUserAccess(userId: string) {
  return window.api.getWith<{ items: AccessItemWire[]; events?: EntitlementEventWire[] }>(`/admin/users/${encodeURIComponent(userId)}/access`);
}

export type RevocableEntitlement = { entitlementId: string; title: string };
export type ActionableEntitlement = {
  entitlementId: string; title: string; revocable: boolean; kind: string | null; carryBalance: number;
  /** Current expiry, compared after an extension whose answer was lost. */
  expiresAt: string | null;
};

function accessTitle(item: AccessItemWire): string {
  return item.short_title || item.title || item.course_code || 'Khoá không tên';
}

function carryOf(item: AccessItemWire): number {
  const n = Number(item.credits?.carry_balance ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function accessCourseKey(item: AccessItemWire): string {
  return (item.course_code || item.product_slug || accessTitle(item)).toLowerCase();
}

/** Course accesses in force that come from an entitlement (a legacy code has none and is not revoked here). */
export function revocableEntitlements(items: AccessItemWire[] | null | undefined): RevocableEntitlement[] {
  return (items ?? [])
    .filter((i) => i.entitlement_id && i.state === 'active')
    .map((i) => ({ entitlementId: String(i.entitlement_id), title: accessTitle(i) }));
}

/**
 * Entitlements offered in Khoá và quyền: active rows have both Gia hạn and Thu hồi;
 * a lapsed (expired, unrevoked) row with no active replacement for that course
 * still offers Gia hạn so long-expired entitlements can be reopened via /extend.
 */
export function actionableEntitlements(items: AccessItemWire[] | null | undefined): ActionableEntitlement[] {
  const list = items ?? [];
  const activeCourseKeys = new Set<string>();
  const latestExpiredByCourse = new Map<string, AccessItemWire>();
  for (const item of list) {
    if (!item.entitlement_id) continue;
    const key = accessCourseKey(item);
    if (item.state === 'active') activeCourseKeys.add(key);
    else if (item.state === 'expired') latestExpiredByCourse.set(key, item);
  }
  const latestExpiredIds = new Set<string>();
  for (const [key, item] of latestExpiredByCourse.entries()) {
    if (!activeCourseKeys.has(key) && item.entitlement_id) {
      latestExpiredIds.add(String(item.entitlement_id));
    }
  }
  const out: ActionableEntitlement[] = [];
  for (const item of list) {
    if (!item.entitlement_id) continue;
    const id = String(item.entitlement_id);
    if (item.state === 'active') {
      out.push({ entitlementId: id, title: accessTitle(item), revocable: true, kind: item.kind ?? null, carryBalance: carryOf(item), expiresAt: item.expires_at ?? null });
    } else if (item.state === 'expired' && latestExpiredIds.has(id)) {
      out.push({ entitlementId: id, title: accessTitle(item), revocable: false, kind: item.kind ?? null, carryBalance: carryOf(item), expiresAt: item.expires_at ?? null });
    }
  }
  return out;
}
