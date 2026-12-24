// @ts-check
// EXAMWRITE-0068 T001 (FR-008, FR-009): pure decisions for the Writing draft
// copy kept on this device. No DOM, no storage, no network: the caller reads
// storage and the server, passes the values in, and acts on the answer.
//
// Rules the functions encode:
//  - Texts are compared by exact string value (never trimmed, never by time):
//    `writing_drafts.updated_at` also moves on paste-log writes (mig 042), so
//    it says nothing about whether the text changed.
//  - A copy is only ever applied without asking while the server still holds
//    the copy's `baseText` (nothing was written elsewhere since this device
//    last knew the server text). Otherwise the learner chooses; neither side
//    is overwritten silently.
//  - A copy that is missing, malformed or of unknown base is never applied on
//    its own; the server draft is used and, where a choice exists, asked.

/**
 * `baseText` is the `draft_text` the last `PATCH /draft` acked (or the server
 * text read when the assignment was opened). `baseSavedAt` is display only.
 * @typedef {{ text: string, ownerKey: string, attemptKey: string, expiresAt: number, savedAt?: number | string | null, baseText?: string | null, baseSavedAt?: string | null, wordCount?: number }} WritingLocalCopy
 * @typedef {{ ownerKey: string, assignmentId: string, now: number }} CopyScope the signed-in account, the open assignment and the current time (passed in, so the module stays pure)
 * @typedef {{ text: string, wordCount: number, savedAt: number | string | null }} DraftSide
 * @typedef {{ action: 'receipt' } | { action: 'use-server', text: string, clearCopy: boolean, reason: string } | { action: 'use-local', text: string, upload: true, clearCopy: false, reason: string } | { action: 'ask', local: DraftSide, server: DraftSide, afterSubmit?: boolean }} RecoveryDecision
 */

import { countWords } from './writing-word-count.mjs';

export { countWords };

/**
 * A stored record is usable only if it belongs to this account and this
 * assignment, has not expired, `text` is a string and `baseText`, when
 * present, is a string or null. Anything else (corrupt shape, another
 * account's or another assignment's record, an expired leftover, a missing
 * scope) is treated as no copy: this is the last guard before a copy is
 * uploaded, so it fails closed (FR-008: another account's work is not read,
 * not restored, not sent; copies expire after 7 days).
 * @param {unknown} copy
 * @param {CopyScope | null | undefined} scope
 * @returns {copy is WritingLocalCopy}
 */
export function isUsableCopy(copy, scope) {
  if (!scope || !scope.ownerKey || !scope.assignmentId || typeof scope.now !== 'number') return false;
  if (!copy || typeof copy !== 'object') return false;
  const c = /** @type {Record<string, unknown>} */ (copy);
  if (typeof c.text !== 'string') return false;
  if (c.ownerKey !== scope.ownerKey) return false;
  if (c.attemptKey !== scope.assignmentId) return false;
  if (typeof c.expiresAt !== 'number' || !(scope.now < c.expiresAt)) return false;
  if ('baseText' in c && c.baseText !== null && c.baseText !== undefined && typeof c.baseText !== 'string') return false;
  return true;
}

/**
 * FR-008 "when leaving": the copy counts as kept only if the record read back
 * from storage holds exactly the text in the input box (same string, hence
 * same length), or the server already acked exactly that text. A failed write,
 * a missing read-back or a different text is "not kept": the caller must not
 * offer any button that promises a kept copy.
 * @param {{ inputText: string, readBack?: unknown, ackedText?: string | null, scope?: CopyScope | null }} args
 */
export function verifyLocalCopy({ inputText, readBack = null, ackedText = null, scope = null }) {
  if (typeof inputText !== 'string') return { kept: false, via: 'none' };
  if (typeof ackedText === 'string' && ackedText === inputText) return { kept: true, via: 'server' };
  if (isUsableCopy(readBack, scope) && readBack.text === inputText) return { kept: true, via: 'local' };
  return { kept: false, via: 'none' };
}

/**
 * FR-009 step 1: `local` is the text written after the submit, `server` the
 * text of that submit (the receipt), whichever place each was found in.
 * @param {{ found: string, savedAt: number | string | null, submitted: string, submittedAt: string | null }} args
 * @returns {RecoveryDecision}
 */
export function askAfterSubmit({ found, savedAt, submitted, submittedAt }) {
  return {
    action: 'ask', afterSubmit: true,
    local: { text: found, wordCount: countWords(found), savedAt },
    server: { text: submitted, wordCount: countWords(submitted), savedAt: submittedAt },
  };
}

/**
 * FR-009: what to do when an assignment is opened.
 * @param {{
 *   receipt?: unknown,
 *   readOnly?: boolean,
 *   serverText?: string | null,
 *   serverSavedAt?: number | string | null,
 *   copy?: unknown,
 *   scope?: CopyScope | null,
 * }} args
 * @returns {RecoveryDecision}
 */
export function decideRecovery({ receipt = null, readOnly = false, serverText = '', serverSavedAt = null, copy = null, scope = null }) {
  const server = typeof serverText === 'string' ? serverText : '';
  // 1. An unconfirmed submit receipt keeps its existing behaviour: it wins.
  if (receipt) return { action: 'receipt' };
  // Archived (read-only) work never asks and never uses the copy; leave it alone.
  if (readOnly) return { action: 'use-server', text: server, clearCopy: false, reason: 'read-only' };
  // 4a. No usable copy: the server draft, as today.
  if (!isUsableCopy(copy, scope)) return { action: 'use-server', text: server, clearCopy: false, reason: 'no-copy' };
  // 4b. Same text: the server draft; the copy is redundant and can go.
  // An empty copy is a valid edit (the learner may have deleted everything
  // offline), so it goes through the same comparison below, not a shortcut.
  if (copy.text === server) return { action: 'use-server', text: server, clearCopy: true, reason: 'same-text' };
  // 2. Server unchanged since this device last knew it: use the copy, no question.
  if (typeof copy.baseText === 'string' && copy.baseText === server) {
    return { action: 'use-local', text: copy.text, upload: true, clearCopy: false, reason: 'server-unchanged' };
  }
  // 3. Server moved on (or the copy's base is unknown): the learner chooses.
  return {
    action: 'ask',
    local: { text: copy.text, wordCount: countWords(copy.text), savedAt: copy.savedAt ?? null },
    server: { text: server, wordCount: countWords(server), savedAt: serverSavedAt },
  };
}

/**
 * FR-009 step 3 outcome. Local: put it up with the normal `PATCH /draft`
 * (the copy is removed only when that is acked). Server: drop the copy.
 * @param {RecoveryDecision} decision
 * @param {'local' | 'server'} choice
 * @returns {{ text: string, upload: boolean, clearCopy: boolean }}
 */
export function applyChoice(decision, choice) {
  if (decision.action !== 'ask') throw new Error('applyChoice needs an "ask" decision');
  if (choice === 'local') return { text: decision.local.text, upload: true, clearCopy: false };
  if (choice === 'server') return { text: decision.server.text, upload: false, clearCopy: true };
  throw new Error('choice must be "local" or "server"');
}
