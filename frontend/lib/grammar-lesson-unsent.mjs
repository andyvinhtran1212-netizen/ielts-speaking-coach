// @ts-check
// Where `/course/grammar-lesson` keeps answers not sent yet: this tab's
// sessionStorage, one key per account and assignment. The account is read from
// the key alone, so AuthProvider can drop them on any page, not only while the
// lesson is open: a sign-out drops every draft, an account signing in drops
// every other account's. Each tab, a duplicated one included, clears its own.
// The explicit logout buttons drop them too (clearWritingLocalDrafts), for the
// pages without an AuthProvider.
import { hasPersistedAuthSession, UNSENT_GRAMMAR_PREFIX as PREFIX } from './auth/sign-out-state.mjs';

/** @param {string} accountId @param {string} itemId */
export function unsentGrammarKey(accountId, itemId) {
  return `${PREFIX}${accountId}:${itemId}`;
}

/**
 * Remove this tab's drafts except those of `accountId`. Without an account
 * (null) remove them all, unless a session is still stored on the device: the
 * page only failed to read it (offline, auth library late), nobody signed out.
 * Never throws: auth must proceed.
 * @param {string | null} accountId
 */
export function clearUnsentGrammarAnswers(accountId) {
  if (!accountId && hasPersistedAuthSession()) return;
  try {
    const storage = window.sessionStorage;
    const doomed = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key?.startsWith(PREFIX) && !(accountId && key.startsWith(unsentGrammarKey(accountId, '')))) doomed.push(key);
    }
    for (const key of doomed) storage.removeItem(key);
  } catch { /* storage blocked: nothing stored */ }
}
