// Tab-scoped sign-out state shared by <aver-chrome>, the Next sign-out
// buttons and /login (U-07).
//
// supabase-js v2 signOut() clears its localStorage session only AFTER the
// network revoke succeeds. When the revoke resolves with an error — including
// "Failed to fetch" because a navigation started while it was in flight — the
// session stays persisted even though the server may already have revoked it.
// /login then boots that dead session and shows the raw /auth/me 401
// ("Token không hợp lệ hoặc đã hết hạn") to a user who just logged out.
//
// Sign-out flows therefore (1) remember which session this tab is ending
// BEFORE the revoke, so /login can recognise it even if the page dies
// mid-revoke, and (2) purge the persisted session after the revoke settles,
// whatever its outcome.

export const SIGNED_OUT_SESSION_KEY = 'aver-signed-out-session';

// supabase-js default storage keys: sb-<project-ref>-auth-token[-suffix].
const SUPABASE_AUTH_STORAGE_KEY = /^sb-.+-auth-token(?:-code-verifier|-user)?$/;
const SUPABASE_SESSION_KEY = /^sb-.+-auth-token$/;

// When privacy settings deny Web Storage, the window.sessionStorage /
// window.localStorage getters themselves throw SecurityError. Every helper
// therefore resolves its default storage INSIDE its guard (never as a default
// parameter, which is evaluated before the try) so logout always proceeds.
const tabStorage = (storage) => storage || window.sessionStorage;
const persistentStorage = (storage) => storage || window.localStorage;

/** The GoTrue `session_id` claim of an access token, or null. */
export function sessionIdOf(accessToken) {
  try {
    const payload = String(accessToken || '').split('.')[1];
    if (!payload) return null;
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof claims.session_id === 'string' && claims.session_id ? claims.session_id : null;
  } catch (e) {
    return null;
  }
}

/** Record the session the user is ending. Never throws; never navigates. */
export async function rememberSignedOutSession(client, storage) {
  try {
    const result = await client.auth.getSession();
    const sessionId = sessionIdOf(result && result.data && result.data.session
      && result.data.session.access_token);
    if (sessionId) tabStorage(storage).setItem(SIGNED_OUT_SESSION_KEY, sessionId);
  } catch (e) { /* the post-revoke purge still runs */ }
}

/** True when the token belongs to a session this tab already signed out. */
export function isSignedOutSession(accessToken, storage) {
  const sessionId = sessionIdOf(accessToken);
  try {
    return Boolean(sessionId) && tabStorage(storage).getItem(SIGNED_OUT_SESSION_KEY) === sessionId;
  } catch (e) {
    return false;
  }
}

export function forgetSignedOutSession(storage) {
  try { tabStorage(storage).removeItem(SIGNED_OUT_SESSION_KEY); } catch (e) { /* best effort */ }
}

/** Remove every persisted supabase-js session key (idempotent). */
export function clearPersistedAuthSession(storage) {
  try {
    const store = persistentStorage(storage);
    const keys = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && SUPABASE_AUTH_STORAGE_KEY.test(key)) keys.push(key);
    }
    keys.forEach((key) => store.removeItem(key));
  } catch (e) { /* storage unavailable: nothing persisted to clear */ }
}

/**
 * True while a supabase-js session is still stored: a null session then means
 * the network or the auth library failed, not a sign-out. Unreadable storage
 * counts as no session.
 */
export function hasPersistedAuthSession(storage) {
  try {
    const store = persistentStorage(storage);
    for (let i = 0; i < store.length; i += 1) {
      if (SUPABASE_SESSION_KEY.test(store.key(i) || '')) return true;
    }
  } catch (e) { /* storage unavailable */ }
  return false;
}

const WRITING_LOCAL_DRAFT_PREFIX = 'aver:writing-local-draft:v1:';
/** Unsent answers of /course/grammar-lesson (lib/grammar-lesson-unsent.mjs). */
export const UNSENT_GRAMMAR_PREFIX = 'av-grammar-lesson-unsent:';
/** Writing kept on the device by the same lesson (lib/grammar-lesson-draft.mjs). */
export const GRAMMAR_DRAFT_PREFIX = 'av-grammar-lesson-draft:';
/** Unsent answers of an Advanced Vocabulary lesson, kept in localStorage (lib/advanced-vocab-local-draft.mjs, item 626). */
const ADVANCED_VOCAB_DRAFT_PREFIX = 'aver:advanced-vocab-draft:v1:';

/**
 * Remove every tab-scoped Writing local draft on explicit logout (H98), and
 * the unsent grammar-lesson answers with them, the writing kept in
 * localStorage and the Advanced Vocabulary answers included. A session that merely ends does not come through here.
 */
export function clearWritingLocalDrafts(storage, deviceStorage) {
  try {
    const store = tabStorage(storage);
    const keys = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && (key.startsWith(WRITING_LOCAL_DRAFT_PREFIX) || key.startsWith(UNSENT_GRAMMAR_PREFIX))) keys.push(key);
    }
    keys.forEach((key) => store.removeItem(key));
  } catch (e) { /* storage unavailable: logout must proceed */ }
  clearGrammarDrafts(null, deviceStorage);
  try {
    const store = persistentStorage(deviceStorage);
    const keys = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(ADVANCED_VOCAB_DRAFT_PREFIX)) keys.push(key);
    }
    keys.forEach((key) => store.removeItem(key));
  } catch (e) { /* storage unavailable: logout must proceed */ }
}

/**
 * Remove the grammar-lesson writing kept on this device: all of it on an
 * explicit logout (null), every other account's when `accountId` signs in.
 * Decided from the key alone, never reading the text.
 */
export function clearGrammarDrafts(accountId, storage) {
  try {
    const store = persistentStorage(storage);
    const keys = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(GRAMMAR_DRAFT_PREFIX) && !(accountId && key.startsWith(`${GRAMMAR_DRAFT_PREFIX}${accountId}:`))) keys.push(key);
    }
    keys.forEach((key) => store.removeItem(key));
  } catch (e) { /* storage unavailable: auth must proceed */ }
}
