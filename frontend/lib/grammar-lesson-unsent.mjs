// @ts-check
// Where `/course/grammar-lesson` keeps answers not sent yet: this tab's
// sessionStorage, one key per account and assignment. The account is read from
// the key alone, so AuthProvider can drop them on any page, not only while the
// lesson is open: a null session drops every draft, an account signing in drops
// every other account's. Each tab, a duplicated one included, clears its own.
// The explicit logout buttons drop them too (clearWritingLocalDrafts), for the
// pages without an AuthProvider.
import { UNSENT_GRAMMAR_PREFIX as PREFIX } from './auth/sign-out-state.mjs';

/** @param {string} accountId @param {string} itemId */
export function unsentGrammarKey(accountId, itemId) {
  return `${PREFIX}${accountId}:${itemId}`;
}

/**
 * Remove every draft except those of `keepAccountId`; null keeps none.
 * @param {Storage} storage
 * @param {string | null} keepAccountId
 */
export function clearUnsentGrammarAnswers(storage, keepAccountId) {
  const doomed = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key?.startsWith(PREFIX) && !(keepAccountId && key.startsWith(unsentGrammarKey(keepAccountId, '')))) doomed.push(key);
  }
  for (const key of doomed) storage.removeItem(key);
}
