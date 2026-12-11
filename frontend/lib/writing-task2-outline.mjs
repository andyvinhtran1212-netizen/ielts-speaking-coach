// WR-T2-OUTLINE-A-1 (D-091 #50): Optional 3-line outline helper for Writing
// self-practice Task 2.
//
// Invariants:
// - Local-only: stored in localStorage keyed by accountId + self-practice sessionId.
//   Never sent to server or included in grading / draft PATCH / submit payloads.
// - Scoped strictly to self-practice Task 2 (never assigned essays, exam/mock,
//   scratchpad, or Task 1).
// - Cleared once the self-practice session is submitted.

import { writingTipMatchesFilters } from './writing-tip-filter.mjs';

const OUTLINE_PREFIX = 'aver:writing-sp-outline:v1:';
export const OUTLINE_MAX_CHARS_PER_FIELD = 2000;
export const OUTLINE_FIELD_MAX_CHARS = OUTLINE_MAX_CHARS_PER_FIELD;
export const OUTLINE_MOBILE_BREAKPOINT_PX = 640;
export const OUTLINE_COPY_TTL_MS = 5 * 60 * 1000;

function validIds(accountId, sessionId) {
  return typeof accountId === 'string' && accountId !== ''
    && typeof sessionId === 'string' && sessionId !== '';
}

function emptyOutline() {
  return { thesis: '', body1: '', body2: '' };
}

function clampField(value) {
  if (typeof value !== 'string') return '';
  return value.length > OUTLINE_MAX_CHARS_PER_FIELD
    ? value.slice(0, OUTLINE_MAX_CHARS_PER_FIELD)
    : value;
}

export function outlineStorageKey(accountId, sessionId) {
  return OUTLINE_PREFIX + encodeURIComponent(accountId) + ':' + encodeURIComponent(sessionId);
}

/**
 * Returns true only for an active Writing self-practice Task 2 session
 * (excluding assigned essays, exam room, scratchpad, exam-only mocks, and Task 1).
 *
 * @param {{
 *   selfPractice?: { sessionId?: string | null } | null,
 *   assignmentId?: string | null,
 *   composeScratchpad?: boolean,
 *   room?: unknown,
 *   taskType?: string | null,
 *   examOnly?: boolean,
 * }} [ctx]
 * @returns {boolean}
 */
export function isSelfPracticeTask2(ctx = {}) {
  const {
    selfPractice = null,
    assignmentId = null,
    composeScratchpad = false,
    room = null,
    taskType = '',
    examOnly = false,
  } = ctx || {};
  if (!selfPractice || typeof selfPractice.sessionId !== 'string' || selfPractice.sessionId === '') {
    return false;
  }
  if (assignmentId || composeScratchpad || room || examOnly) return false;
  const normalized = String(taskType || '').trim().toLowerCase();
  return normalized === 'task2' || normalized === 'task_2';
}

/** Reads the saved outline for (accountId, sessionId), or null if absent/invalid. */
export function readTask2Outline(storage, accountId, sessionId) {
  if (!storage || !validIds(accountId, sessionId)) return null;
  const key = outlineStorageKey(accountId, sessionId);
  let raw;
  try { raw = storage.getItem(key); } catch { return null; }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      storage.removeItem(key);
      return null;
    }
    const thesis = clampField(parsed.thesis);
    const body1 = clampField(parsed.body1);
    const body2 = clampField(parsed.body2);
    if (!thesis.trim() && !body1.trim() && !body2.trim()) {
      storage.removeItem(key);
      return null;
    }
    return parsed.hasExternalPaste === true
      ? { thesis, body1, body2, hasExternalPaste: true }
      : { thesis, body1, body2 };
  } catch {
    try { storage.removeItem(key); } catch { /* ignore storage errors */ }
    return null;
  }
}

/**
 * Persists the 3 outline fields for (accountId, sessionId). Removes the entry
 * when all fields are blank so empty edits leave no stale keys behind.
 */
export function writeTask2Outline(storage, accountId, sessionId, outline, now = Date.now()) {
  if (!storage || !validIds(accountId, sessionId)) return false;
  const src = outline || emptyOutline();
  const thesis = clampField(src.thesis);
  const body1 = clampField(src.body1);
  const body2 = clampField(src.body2);
  const hasExternalPaste = Boolean(src.hasExternalPaste);
  if (!thesis.trim() && !body1.trim() && !body2.trim()) {
    clearTask2Outline(storage, accountId, sessionId);
    return false;
  }
  try {
    storage.setItem(outlineStorageKey(accountId, sessionId), JSON.stringify(
      hasExternalPaste
        ? { thesis, body1, body2, hasExternalPaste: true, updatedAt: now }
        : { thesis, body1, body2, updatedAt: now },
    ));
    return true;
  } catch {
    return false;
  }
}

/** Deletes the stored outline for (accountId, sessionId). */
export function clearTask2Outline(storage, accountId, sessionId) {
  if (!storage || !validIds(accountId, sessionId)) return;
  try { storage.removeItem(outlineStorageKey(accountId, sessionId)); } catch { /* ignore */ }
}

/** Removes outline entries belonging to any other (or all, when null) account. */
export function clearForeignTask2Outlines(storage, currentAccountId) {
  if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') return;
  const keepPrefix = typeof currentAccountId === 'string' && currentAccountId !== ''
    ? OUTLINE_PREFIX + encodeURIComponent(currentAccountId) + ':'
    : null;
  const toRemove = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (typeof k === 'string' && k.startsWith(OUTLINE_PREFIX)) {
        if (!keepPrefix || !k.startsWith(keepPrefix)) toRemove.push(k);
      }
    }
    for (const k of toRemove) storage.removeItem(k);
  } catch { /* ignore storage errors */ }
}

/** Collapsed by default on mobile viewports (<= 640px). */
export function shouldCollapseOutlineByDefault(win) {
  if (!win) return false;
  const width = Number(win.innerWidth);
  if (Number.isFinite(width) && width > 0 && width <= OUTLINE_MOBILE_BREAKPOINT_PX) {
    return true;
  }
  try {
    if (typeof win.matchMedia === 'function') {
      const mql = win.matchMedia(`(max-width: ${OUTLINE_MOBILE_BREAKPOINT_PX}px)`);
      if (mql && typeof mql.matches === 'boolean') return mql.matches;
    }
  } catch { /* ignore matchMedia errors */ }
  return false;
}

/** Counts Mẹo viết items matching Task 2 outlines (`task_2` + `both`, type `outline`). */
export function countMatchingTask2OutlineTips(tips) {
  if (!Array.isArray(tips)) return 0;
  let count = 0;
  for (const tip of tips) {
    if (writingTipMatchesFilters(tip, 'task_2', 'outline')) count += 1;
  }
  return count;
}

export function hasMatchingTask2OutlineTips(tips) {
  return countMatchingTask2OutlineTips(tips) > 0;
}

/** Extracts selected text on copy/cut inside an outline field, falling back to full field text. */
export function extractCopiedOutlineText(el, doc) {
  if (!el || typeof el.value !== 'string') return '';
  if (typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number' && el.selectionEnd > el.selectionStart) {
    return el.value.slice(el.selectionStart, el.selectionEnd);
  }
  try {
    const sel = doc?.getSelection?.()?.toString();
    if (typeof sel === 'string' && sel !== '') return sel;
  } catch { /* ignore */ }
  return el.value;
}

/**
 * Returns true when a paste into the essay textarea originates from text copied
 * or cut out of the learner's own active outline panel within the freshness TTL
 * so `recordSelfPracticePaste` does not false-flag self-authored outline notes.
 *
 * @param {string} pastedText
 * @param {{ text?: unknown, kind?: unknown, copiedAt?: unknown } | null | undefined} copyMarker
 * @param {{ thesis?: string, body1?: string, body2?: string } | null | undefined} currentFields
 * @param {number} [now]
 * @returns {boolean}
 */
export function isOutlineCopyPaste(pastedText, copyMarker, currentFields, now = Date.now()) {
  if (typeof pastedText !== 'string' || pastedText === '') return false;
  if (copyMarker?.hasExternalPaste === true || currentFields?.hasExternalPaste === true) {
    return false;
  }
  if (!copyMarker || typeof copyMarker.text !== 'string' || copyMarker.text !== pastedText) {
    return false;
  }
  if (typeof copyMarker.copiedAt !== 'number'
    || (now - copyMarker.copiedAt) < 0
    || (now - copyMarker.copiedAt) > OUTLINE_COPY_TTL_MS) {
    return false;
  }
  if (copyMarker.kind === 'cut') {
    return true;
  }
  const fields = currentFields || emptyOutline();
  return [fields.thesis, fields.body1, fields.body2]
    .some((field) => typeof field === 'string' && field !== '' && field.includes(pastedText));
}
