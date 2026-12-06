// What a device does once the server says another device took the session
// (ENROLL-0060 G05-T20, FR-052, screen 8c). Order matters:
//  1. keep the page's drafts (registered savers, bounded),
//  2. remember the email and time for 8c,
//  3. sign out locally only (the server already ended this session; a global
//     sign-out would end the NEW device's session too),
//  4. purge the persisted session, then replace() to /login?notice=displaced.
import { saveAllDrafts } from '@/lib/auth/draft-savers.mjs';
import { DISPLACED_LOGIN_PATH, rememberDisplaced } from '@/lib/auth/session-claim.mjs';
import { sessionIdOf } from '@/lib/auth/sign-out-state.mjs';

type LocalSignOutClient = {
  auth?: {
    getSession?: () => Promise<{ data?: { session?: { access_token?: string | null; user?: { id?: string | null } | null } | null } | null }>;
    signOut?: (opts?: { scope?: string }) => Promise<unknown>;
    admin?: { signOut?: (jwt: string, scope?: string) => Promise<unknown> };
    storage?: {
      getItem?: (key: string) => Promise<string | null> | string | null;
      removeItem?: (key: string) => Promise<unknown>;
    };
    storageKey?: string;
  };
} | null;

type VerifyPhase = 'before-signout' | 'before-cleanup';

const SUPABASE_MAIN_STORAGE_KEY = /^sb-.+-auth-token$/;

function storedSessionMatchesOrigin(
  raw: string | null | undefined,
  expectedAccountId: string | null | undefined,
  expectedSessionId: string | null | undefined,
): boolean {
  if (!raw) return true;
  let parsed: any = null;
  try { parsed = JSON.parse(raw); } catch { return true; }
  const session = parsed?.currentSession || parsed;
  const storedAccount = typeof session?.user?.id === 'string'
    ? session.user.id
    : typeof parsed?.id === 'string'
      ? parsed.id
      : null;
  const storedToken = typeof session?.access_token === 'string' ? session.access_token : null;
  const storedSid = storedToken ? sessionIdOf(storedToken) : null;
  if (storedAccount && expectedAccountId !== undefined && storedAccount !== expectedAccountId) {
    return false;
  }
  if (expectedSessionId && storedSid && storedSid !== expectedSessionId) {
    return false;
  }
  return true;
}

function persistedStorageBelongsToOtherSession(
  expectedAccountId: string | null | undefined,
  expectedSessionId: string | null | undefined,
): boolean {
  try {
    const store = typeof window !== 'undefined' ? window.localStorage : null;
    if (!store) return false;
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !SUPABASE_MAIN_STORAGE_KEY.test(key)) continue;
      if (!storedSessionMatchesOrigin(store.getItem(key), expectedAccountId, expectedSessionId)) {
        return true;
      }
    }
  } catch { /* storage denied -> defer to provider/client checks */ }
  return false;
}

function clearOwnedPersistedAuthSession(
  expectedAccountId: string | null | undefined,
  expectedSessionId: string | null | undefined,
): void {
  try {
    const store = typeof window !== 'undefined' ? window.localStorage : null;
    if (!store) return;
    const baseKeys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && SUPABASE_MAIN_STORAGE_KEY.test(key)) baseKeys.push(key);
    }
    const ownedPrefixes = new Set<string>();
    for (const key of baseKeys) {
      if (storedSessionMatchesOrigin(store.getItem(key), expectedAccountId, expectedSessionId)) {
        ownedPrefixes.add(key);
        store.removeItem(key);
        store.removeItem(`${key}-code-verifier`);
        store.removeItem(`${key}-user`);
      }
    }
    const orphanKeys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !/^sb-.+-auth-token(?:-code-verifier|-user)$/.test(key)) continue;
      const base = key.replace(/(?:-code-verifier|-user)$/, '');
      if (baseKeys.includes(base) && !ownedPrefixes.has(base)) continue;
      if (key.endsWith('-user') && !storedSessionMatchesOrigin(store.getItem(key), expectedAccountId, expectedSessionId)) {
        continue;
      }
      orphanKeys.push(key);
    }
    orphanKeys.forEach((key) => store.removeItem(key));
  } catch { /* storage unavailable */ }
}

function sessionBelongsToOrigin(
  session: { access_token?: string | null; user?: { id?: string | null } | null } | null | undefined,
  expectedAccountId: string | null | undefined,
  expectedSessionId: string | null | undefined,
): boolean {
  if (!session) return true;
  if (expectedAccountId !== undefined && session.user?.id && session.user.id !== expectedAccountId) {
    return false;
  }
  const sid = session.access_token ? sessionIdOf(session.access_token) : null;
  if (expectedSessionId && sid && sid !== expectedSessionId) {
    return false;
  }
  return true;
}

function matchesWindowSessionState(
  expectedEpoch: number | undefined,
  expectedAccountId: string | null | undefined,
  expectedSessionId: string | null | undefined,
  phase: VerifyPhase,
): boolean {
  if (typeof expectedEpoch !== 'number') return true;
  const state = (typeof window !== 'undefined'
    ? (window as unknown as { __averAuthSessionState?: { epoch?: unknown; accountId?: unknown; sessionId?: unknown } | null }).__averAuthSessionState
    : undefined);
  if (state === undefined) return expectedEpoch === 0 && expectedAccountId == null;
  if (!state) return false;
  const sameSessionId = !expectedSessionId || !state.sessionId || state.sessionId === expectedSessionId;
  if (
    state.epoch === expectedEpoch
    && (expectedAccountId === undefined || state.accountId === expectedAccountId)
    && sameSessionId
  ) {
    return true;
  }
  // client.auth.signOut({ scope: 'local' }) emits SIGNED_OUT (null), advancing epoch by +1.
  // Accept only that single transition during cleanup, never a switch to another account/session.
  return (
    phase === 'before-cleanup'
    && expectedAccountId != null
    && state.accountId === null
    && state.epoch === expectedEpoch + 1
  );
}

export async function signOutDisplaced({
  client,
  email,
  displacedAt = null,
  authEpoch,
  accountId,
  sessionId,
  isSessionCurrent,
  onLocalSignedOut,
  onAbort,
  now = () => new Date().toISOString(),
  navigate = (path: string) => window.location.replace(path),
  draftTimeoutMs,
}: {
  client: LocalSignOutClient;
  email: string | null;
  /** The server's `displaced_at`; the local clock only when it is missing. */
  displacedAt?: string | null;
  authEpoch?: number;
  accountId?: string | null;
  sessionId?: string | null;
  isSessionCurrent?: (phase: VerifyPhase) => boolean;
  onLocalSignedOut?: () => void;
  onAbort?: () => void;
  now?: () => string;
  navigate?: (path: string) => void;
  draftTimeoutMs?: number;
}): Promise<void> {
  const canContinue = (phase: VerifyPhase) => {
    if (isSessionCurrent && !isSessionCurrent(phase)) return false;
    return matchesWindowSessionState(authEpoch, accountId, sessionId, phase);
  };
  const isStillOwned = async (phase: VerifyPhase): Promise<boolean> => {
    let liveSession: any = null;
    try { liveSession = (await client?.auth?.getSession?.())?.data?.session ?? null; } catch { /* ignore */ }
    if (
      !canContinue(phase)
      || persistedStorageBelongsToOtherSession(accountId, sessionId)
      || !sessionBelongsToOrigin(liveSession, accountId, sessionId)
    ) {
      return false;
    }
    const storage = client?.auth?.storage;
    const storageKey = client?.auth?.storageKey;
    if (storage && storageKey && typeof storage.getItem === 'function') {
      try {
        const raw = await storage.getItem(storageKey);
        if (!storedSessionMatchesOrigin(raw, accountId, sessionId) || !canContinue(phase)) {
          return false;
        }
      } catch { /* storage denied -> defer to provider/client checks */ }
    }
    return true;
  };
  let capturedToken: string | null = null;
  try {
    const live = (await client?.auth?.getSession?.())?.data?.session;
    if (live && sessionBelongsToOrigin(live, accountId, sessionId) && typeof live.access_token === 'string') {
      capturedToken = live.access_token;
    }
  } catch { /* ignore */ }

  let saved = 0;
  try { saved = await saveAllDrafts(draftTimeoutMs); } catch { /* drafts never block the sign-out */ }
  if (!canContinue('before-signout') || persistedStorageBelongsToOtherSession(accountId, sessionId)) {
    onAbort?.();
    return;
  }

  // M3: Real GoTrueClient._signOut({ scope: 'local' }) runs _removeSession() unconditionally
  // against the shared client, wiping a newly active account's session or notifying SIGNED_OUT
  // if login switched in-flight. When admin.signOut is present, bind both token revocation and
  // storage/state cleanup strictly to the origin session and never invoke shared client.auth.signOut().
  const adminSignOut = client?.auth?.admin?.signOut;
  if (typeof adminSignOut === 'function') {
    if (capturedToken) {
      try { await adminSignOut.call(client?.auth?.admin, capturedToken, 'local'); } catch { /* fail closed below */ }
    }
    if (!(await isStillOwned('before-cleanup'))) {
      onAbort?.();
      return;
    }
    clearOwnedPersistedAuthSession(accountId, sessionId);
    const storage = client?.auth?.storage;
    const storageKey = client?.auth?.storageKey;
    if (storage && storageKey) {
      try {
        await storage.removeItem?.(storageKey);
        if (!(await isStillOwned('before-cleanup'))) {
          onAbort?.();
          return;
        }
        await storage.removeItem?.(`${storageKey}-code-verifier`);
        if (!(await isStillOwned('before-cleanup'))) {
          onAbort?.();
          return;
        }
        await storage.removeItem?.(`${storageKey}-user`);
      } catch { /* best effort */ }
      if (!(await isStillOwned('before-cleanup'))) {
        onAbort?.();
        return;
      }
    }
    onLocalSignedOut?.();
  } else {
    try { await client?.auth?.signOut?.({ scope: 'local' }); } catch { /* fail closed below */ }
    if (!(await isStillOwned('before-cleanup'))) {
      onAbort?.();
      return;
    }
    clearOwnedPersistedAuthSession(accountId, sessionId);
  }

  // 8c says "Bài bạn đang viết dở đã được lưu nháp." only when a page saved one.
  rememberDisplaced({ email, at: displacedAt || now(), draftsSaved: saved > 0 });
  try { (window as any).api?.clearAuthCache?.(); } catch { /* optional */ }
  navigate(DISPLACED_LOGIN_PATH);
}
