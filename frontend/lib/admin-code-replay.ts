/**
 * Client-side idempotency state for admin access-code issuance (Mục 916 · D-1188).
 *
 * Persists `client_request_id` in sessionStorage per (admin, route, target) so
 * a retry after a network drop or HTTP 5xx reuses the same UUID even after
 * closing and reopening the dialog. A definite HTTP 4xx clears the entry.
 */

export type PendingIssuance = {
  clientRequestId: string;
  fingerprint: string;
  uncertain: boolean;
};

export type IssuanceRoute = 'refill' | 'generate_and_assign';

const STORAGE_PREFIX = 'aver:admin-code-replay:v1:';

function storageKey(profileId: string, route: IssuanceRoute, targetId: string): string {
  return `${STORAGE_PREFIX}${profileId}:${route}:${targetId}`;
}

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function newClientRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizeInstant(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? String(value).trim() : String(ms);
}

export function issuanceFingerprint(fields: {
  targetUserId?: string | null;
  codeType?: string | null;
  cohortId?: string | null;
  permissions?: string[] | null;
  sessionLimit?: number | null;
  expiresAt?: string | null;
  productId?: string | null;
  grantDays?: number | null;
  grantCredits?: number | null;
}): string {
  const perms = Array.from(new Set((fields.permissions && fields.permissions.length ? fields.permissions : ['all']).map(String))).sort();
  return JSON.stringify({
    u: fields.targetUserId || null,
    t: fields.codeType || 'direct',
    c: fields.cohortId || null,
    p: perms,
    l: fields.sessionLimit ?? null,
    e: normalizeInstant(fields.expiresAt),
    pr: fields.productId || null,
    d: fields.grantDays ?? null,
    cr: fields.grantCredits ?? null,
  });
}

export function readPendingIssuance(
  profileId: string,
  route: IssuanceRoute,
  targetId: string,
): PendingIssuance | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey(profileId, route, targetId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingIssuance>;
    if (
      typeof parsed?.clientRequestId === 'string'
      && parsed.clientRequestId.length > 0
      && typeof parsed?.fingerprint === 'string'
    ) {
      return {
        clientRequestId: parsed.clientRequestId,
        fingerprint: parsed.fingerprint,
        uncertain: Boolean(parsed.uncertain),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function savePendingIssuance(
  profileId: string,
  route: IssuanceRoute,
  targetId: string,
  entry: PendingIssuance,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(storageKey(profileId, route, targetId), JSON.stringify(entry));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function clearPendingIssuance(
  profileId: string,
  route: IssuanceRoute,
  targetId: string,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(storageKey(profileId, route, targetId));
  } catch {
    // Ignore storage errors.
  }
}

/** True only for HTTP 4xx responses (definite rejection; safe to drop the key). */
export function isDefiniteClientError(caught: unknown): boolean {
  const status = (caught as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}
