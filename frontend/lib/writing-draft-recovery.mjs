// @ts-check
// EXAMWRITE-0068 FR-008 / FR-009 (task T001): pure decisions for recovering a
// Writing draft. No DOM, network, storage or clock access: callers read the
// on-device copy, the server draft and the submit receipt and pass them in.
//
// Why by value: the server draft is compared with `baseText` (the text the
// device last knew the server held), never by `writing_drafts.updated_at`,
// because `POST .../paste-log` touches that column without changing the text
// (migration 042). Not wired into any page yet (H22 does that).

export const WRITING_SURFACE = 'writing';

/**
 * Record kept under `exam-room:local-copy:writing:{ownerKey}:{assignmentId}`.
 * `savedAt` / `expiresAt` are epoch ms; `baseSavedAt` is display only.
 * @typedef {{
 *   v: 1, surface: 'writing', ownerKey: string, attemptKey: string,
 *   text: string, wordCount: number, savedAt: number, expiresAt: number,
 *   baseText?: string | null, baseSavedAt?: string | null,
 * }} WritingLocalCopy
 */

/** @param {unknown} text */
export function countWords(text) {
  return typeof text === 'string' ? (text.match(/\S+/g) ?? []).length : 0;
}

/**
 * Build the record to store. `baseText` must be exactly the `draft_text` the
 * last acked `PATCH /draft` returned (or the server text read on open).
 * @param {{ ownerKey: string, assignmentId: string, text: string, baseText: string | null,
 *   baseSavedAt?: string | null, savedAt: number, expiresAt: number }} input
 * @returns {WritingLocalCopy}
 */
export function buildWritingCopy({ ownerKey, assignmentId, text, baseText, baseSavedAt = null, savedAt, expiresAt }) {
  return {
    v: 1, surface: WRITING_SURFACE, ownerKey, attemptKey: assignmentId,
    text, wordCount: countWords(text), savedAt, expiresAt, baseText, baseSavedAt,
  };
}

/**
 * Is `copy` a usable record for exactly this account and assignment, not
 * expired and carrying non-blank text? Anything else is treated as no copy.
 * @param {unknown} copy
 * @param {{ ownerKey: string, assignmentId: string, now: number }} scope
 * @returns {copy is WritingLocalCopy}
 */
export function isUsableCopy(copy, { ownerKey, assignmentId, now }) {
  const c = /** @type {any} */ (copy);
  return Boolean(c) && typeof c === 'object' && c.v === 1 && c.surface === WRITING_SURFACE
    && Boolean(ownerKey) && Boolean(assignmentId)
    && c.ownerKey === ownerKey && c.attemptKey === assignmentId
    && typeof c.text === 'string' && c.text.trim() !== ''
    && typeof c.savedAt === 'number' && typeof c.expiresAt === 'number' && now < c.expiresAt;
}

/**
 * FR-008 "khi rời": the copy counts as kept only if what was read back from
 * storage equals the box text exactly (length included). Nothing read back
 * (write failed, storage broken, record missing/foreign) means not kept.
 * The caller also treats a `PATCH /draft` ack of the same text as kept.
 * @param {unknown} readBack the record read from storage right after writing, or null
 * @param {string} boxText current text of the editor
 * @param {{ ownerKey: string, assignmentId: string, now: number }} scope
 */
export function verifyLocalCopy(readBack, boxText, scope) {
  if (typeof boxText !== 'string') return false;
  if (!isUsableCopy(readBack, scope)) return false;
  return readBack.text.length === boxText.length && readBack.text === boxText;
}

/**
 * @typedef {{ text: string, wordCount: number, savedAt: number | string | null }} DraftSide
 * @typedef {
 *   | { action: 'receipt' }
 *   | { action: 'use-server', reason: 'read-only' | 'no-copy' | 'same-text', clearCopy: boolean }
 *   | { action: 'use-local', text: string, upload: true }
 *   | { action: 'ask', local: DraftSide, server: DraftSide }
 * } RecoveryPlan
 */

/**
 * FR-009, in order:
 *  1. an unconfirmed submit receipt wins (existing behaviour, reconcile first);
 *  read-only (archived) work never asks and never uses the copy;
 *  4. no usable copy, or same text as the server: the server draft;
 *  2. copy differs and the server still equals `baseText`: use the copy
 *     silently (caller uploads it with a normal `PATCH /draft`);
 *  3. otherwise (server differs from both, or `baseText` unknown so the
 *     server cannot be shown unchanged): ask, overwriting neither side.
 * A blank copy is ignored so it can never erase a saved draft. The server
 * draft's timestamp is for display only, never for the decision.
 * @param {{
 *   receipt?: unknown, readOnly?: boolean, copy: unknown,
 *   serverText: string | null | undefined, serverSavedAt?: number | string | null,
 *   ownerKey: string, assignmentId: string, now: number,
 * }} input
 * @returns {RecoveryPlan}
 */
export function planDraftRecovery({ receipt, readOnly = false, copy, serverText, serverSavedAt = null, ownerKey, assignmentId, now }) {
  if (receipt) return { action: 'receipt' };
  const server = typeof serverText === 'string' ? serverText : '';
  if (readOnly) return { action: 'use-server', reason: 'read-only', clearCopy: false };
  if (!isUsableCopy(copy, { ownerKey, assignmentId, now })) {
    return { action: 'use-server', reason: 'no-copy', clearCopy: false };
  }
  if (copy.text === server) return { action: 'use-server', reason: 'same-text', clearCopy: true };
  if (typeof copy.baseText === 'string' && copy.baseText === server) {
    return { action: 'use-local', text: copy.text, upload: true };
  }
  return {
    action: 'ask',
    local: { text: copy.text, wordCount: countWords(copy.text), savedAt: copy.savedAt },
    server: { text: server, wordCount: countWords(server), savedAt: serverSavedAt },
  };
}
