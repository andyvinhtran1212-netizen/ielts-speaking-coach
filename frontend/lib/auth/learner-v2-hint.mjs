// Pure browser-storage helpers for the non-authoritative `learner_v2` hint
// used during `AuthProvider` `initial-loading` and `/auth/me` boot. Kept in `.mjs`
// so `node --test` contract suites (e.g. `core-operation-integration.test.mjs`)
// can import the exact helpers used by `AuthProvider.applySession`.

export const LEARNER_V2_HINT_PREFIX = 'aver:learner_v2_hint:';
const SUPABASE_AUTH_TOKEN_KEY = /^sb-.+-auth-token$/;
const hintListeners = new Set();

function hintStorageKey(accountId) {
  return `${LEARNER_V2_HINT_PREFIX}${accountId}`;
}

function notifyHintListeners() {
  hintListeners.forEach((listener) => listener());
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readLearnerV2Hint(accountId, storage) {
  if (!accountId) return null;
  try {
    const store = resolveStorage(storage);
    if (!store) return null;
    const raw = store.getItem(hintStorageKey(accountId));
    if (raw === '1') return 'on';
    if (raw === '0') return 'off';
    return null;
  } catch {
    return null;
  }
}

export function writeLearnerV2Hint(accountId, value, storage) {
  if (!accountId) return;
  try {
    const store = resolveStorage(storage);
    if (!store) return;
    store.setItem(hintStorageKey(accountId), value === 'on' ? '1' : '0');
    notifyHintListeners();
  } catch {
    // Storage unavailable: treat as no hint without breaking auth/hub boot.
  }
}

export function clearLearnerV2Hints(storage) {
  try {
    const store = resolveStorage(storage);
    if (!store) return;
    const keys = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(LEARNER_V2_HINT_PREFIX)) keys.push(key);
    }
    if (!keys.length) return;
    keys.forEach((key) => store.removeItem(key));
    notifyHintListeners();
  } catch {
    // Storage unavailable: sign-out must proceed.
  }
}

export function clearForeignLearnerV2Hints(keepAccountId, storage) {
  if (!keepAccountId) return;
  try {
    const store = resolveStorage(storage);
    if (!store) return;
    const keepKey = hintStorageKey(keepAccountId);
    const foreignKeys = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(LEARNER_V2_HINT_PREFIX) && key !== keepKey) foreignKeys.push(key);
    }
    if (!foreignKeys.length) return;
    foreignKeys.forEach((key) => store.removeItem(key));
    notifyHintListeners();
  } catch {
    // Storage unavailable: auth must proceed.
  }
}

function readPersistedSupabaseAccountId(store) {
  const found = new Set();
  let tokenKeyCount = 0;
  for (let i = 0; i < store.length; i += 1) {
    const key = store.key(i);
    if (!key || !SUPABASE_AUTH_TOKEN_KEY.test(key)) continue;
    tokenKeyCount += 1;
    const raw = store.getItem(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const id = parsed?.user?.id ?? parsed?.currentSession?.user?.id;
      if (typeof id === 'string' && id) found.add(id);
    } catch {
      // Ignore unreadable token payloads and fall through fail-closed below.
    }
  }
  if (found.size === 1) return { present: true, accountId: [...found][0] };
  return { present: tokenKeyCount > 0, accountId: null };
}

/**
 * Resolves a saved v2 hint before `AuthProvider` finishes `initial-loading`
 * without crossing accounts: uses the persisted Supabase session user ID when
 * present, or a sole remembered hint entry when no conflicting session exists.
 */
export function readEffectiveLearnerV2Hint(accountId, status, storage) {
  if (accountId) return readLearnerV2Hint(accountId, storage);
  if (status !== 'initial-loading') return null;
  try {
    const store = resolveStorage(storage);
    if (!store) return null;
    const supa = readPersistedSupabaseAccountId(store);
    if (supa.accountId) return readLearnerV2Hint(supa.accountId, store);
    if (supa.present) return null;
    const hintKeys = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(LEARNER_V2_HINT_PREFIX)) hintKeys.push(key);
    }
    if (hintKeys.length !== 1) return null;
    const ownerId = hintKeys[0].slice(LEARNER_V2_HINT_PREFIX.length);
    return ownerId ? readLearnerV2Hint(ownerId, store) : null;
  } catch {
    return null;
  }
}

export function subscribeLearnerV2Hint(listener) {
  hintListeners.add(listener);
  if (typeof window === 'undefined') {
    return () => {
      hintListeners.delete(listener);
    };
  }
  const onStorage = (event) => {
    if (!event.key || event.key.startsWith(LEARNER_V2_HINT_PREFIX)) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    hintListeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}
