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
 * @typedef {{ text: string, savedAt?: number | string | null, baseText?: string | null, baseSavedAt?: string | null, wordCount?: number }} WritingLocalCopy
 * @typedef {{ text: string, wordCount: number, savedAt: number | string | null }} DraftSide
 * @typedef {{ action: 'receipt' } | { action: 'use-server', text: string, clearCopy: boolean, reason: string } | { action: 'use-local', text: string, upload: true, clearCopy: false, reason: string } | { action: 'ask', local: DraftSide, server: DraftSide }} RecoveryDecision
 */

/** Same counting as the Writing editor's word counter. @param {unknown} text */
export function countWords(text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/**
 * A stored record is usable only if `text` is a string and `baseText`, when
 * present, is a string or null. Anything else (corrupt JSON shape, older or
 * foreign record) is treated as no copy.
 * @param {unknown} copy
 * @returns {copy is WritingLocalCopy}
 */
export function isUsableCopy(copy) {
  if (!copy || typeof copy !== 'object') return false;
  const c = /** @type {Record<string, unknown>} */ (copy);
  if (typeof c.text !== 'string') return false;
  if ('baseText' in c && c.baseText !== null && c.baseText !== undefined && typeof c.baseText !== 'string') return false;
  return true;
}

/**
 * FR-008 "when leaving": the copy counts as kept only if the record read back
 * from storage holds exactly the text in the input box (same string, hence
 * same length), or the server already acked exactly that text. A failed write,
 * a missing read-back or a different text is "not kept": the caller must not
 * offer any button that promises a kept copy.
 * @param {{ inputText: string, readBack?: unknown, ackedText?: string | null }} args
 */
export function verifyLocalCopy({ inputText, readBack = null, ackedText = null }) {
  if (typeof inputText !== 'string') return { kept: false, via: 'none' };
  if (typeof ackedText === 'string' && ackedText === inputText) return { kept: true, via: 'server' };
  if (isUsableCopy(readBack) && readBack.text === inputText) return { kept: true, via: 'local' };
  return { kept: false, via: 'none' };
}

/**
 * FR-009: what to do when an assignment is opened.
 * @param {{
 *   receipt?: unknown,
 *   readOnly?: boolean,
 *   serverText?: string | null,
 *   serverSavedAt?: number | string | null,
 *   copy?: unknown,
 * }} args
 * @returns {RecoveryDecision}
 */
export function decideRecovery({ receipt = null, readOnly = false, serverText = '', serverSavedAt = null, copy = null }) {
  const server = typeof serverText === 'string' ? serverText : '';
  // 1. An unconfirmed submit receipt keeps its existing behaviour: it wins.
  if (receipt) return { action: 'receipt' };
  // Archived (read-only) work never asks and never uses the copy; leave it alone.
  if (readOnly) return { action: 'use-server', text: server, clearCopy: false, reason: 'read-only' };
  // 4a. No usable copy: the server draft, as today.
  if (!isUsableCopy(copy)) return { action: 'use-server', text: server, clearCopy: false, reason: 'no-copy' };
  // 4b. Same text, or an empty copy (nothing to lose): the server draft; a
  // same-text copy is redundant and can go.
  if (copy.text === server) return { action: 'use-server', text: server, clearCopy: true, reason: 'same-text' };
  if (copy.text === '') return { action: 'use-server', text: server, clearCopy: true, reason: 'empty-copy' };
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
