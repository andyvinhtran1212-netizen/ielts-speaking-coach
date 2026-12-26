// Unsent writing in an assigned grammar lesson (GRAMMAR-LESSON-WRITING-DRAFT-LOST-1).
// The server keeps no draft of these questions, so this device is the only copy
// until the answer is saved. One key per account, assignment and question.
// Every logout button removes them (clearWritingLocalDrafts), another account
// signing in removes them too (AuthProvider); an expired session keeps them.
import { GRAMMAR_DRAFT_PREFIX as DRAFT_PREFIX } from './auth/sign-out-state.mjs';

/** Counted from the last keystroke. The page never promises this number. */
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * @param {string} userId
 * @param {string} itemId
 * @param {string} questionId
 */
export function draftKey(userId, itemId, questionId) {
  return `${DRAFT_PREFIX}${userId}:${itemId}:${questionId}`;
}

/** @returns {Storage | null} */
function store() {
  try { return window.localStorage; } catch { return null; }
}

/** @param {string | null | undefined} raw @param {number} now @returns {string | null} */
function usableText(raw, now) {
  try {
    const value = JSON.parse(raw || 'null');
    if (typeof value?.text !== 'string' || !value.text || typeof value.at !== 'number') return null;
    return now - value.at <= DRAFT_MAX_AGE_MS ? value.text : null;
  } catch { return null; }
}

/** @param {string} key @param {number} [now] */
export function readDraft(key, now = Date.now()) {
  try { return usableText(store()?.getItem(key), now) || ''; } catch { return ''; }
}

/** @param {string} key */
export function removeDraft(key) {
  try { store()?.removeItem(key); } catch { /* nothing kept here */ }
}

/**
 * Keep `text` on this device. True only when reading it back gives exactly that
 * text; a failed write leaves the older copy where it is.
 * @param {string} key
 * @param {string} text
 * @param {number} [now]
 */
export function keepDraft(key, text, now = Date.now()) {
  if (!text) { removeDraft(key); return true; }
  try { store()?.setItem(key, JSON.stringify({ text, at: now })); } catch { return false; }
  return readDraft(key, now) === text;
}

/** Drop expired or unreadable drafts of every account and lesson on this device. */
export function sweepDrafts(now = Date.now()) {
  const area = store();
  if (!area) return;
  try {
    const keys = Array.from({ length: area.length }, (_, index) => area.key(index));
    for (const key of keys) {
      if (key?.startsWith(DRAFT_PREFIX) && usableText(area.getItem(key), now) === null) area.removeItem(key);
    }
  } catch { /* storage blocked: nothing to sweep */ }
}

/**
 * What the page holds for each writing question once the server has answered.
 * Text already on the page wins over the device copy, which can be older when
 * storage stopped working halfway. A question the server has saved drops only
 * the copy that is the same text; a different one stays for the learner, unless
 * it is only the last thing this page managed to keep before storage failed.
 *
 * @param {{ id: string, type?: string | null, answer_text?: string | null }[]} questions
 * @param {Record<string, string>} onPage
 * @param {(questionId: string) => string} keyOf
 * @param {Record<string, string>} [keptHere] the text this page last kept, per question
 * @returns {{ drafts: Record<string, string>, restored: string[] }}
 */
export function settleDrafts(questions, onPage, keyOf, keptHere = {}) {
  /** @type {Record<string, string>} */
  const drafts = {};
  /** @type {string[]} */
  const restored = [];
  for (const question of questions) {
    if (question.type !== 'writing') continue;
    const { id, answer_text: saved } = question;
    let kept = readDraft(keyOf(id));
    if (saved != null) {
      if (kept === saved || (onPage[id] === saved && kept === keptHere[id])) { removeDraft(keyOf(id)); kept = ''; }
      const text = onPage[id] && onPage[id] !== saved ? onPage[id] : kept;
      if (text.trim()) drafts[id] = text;
    } else if (onPage[id]) drafts[id] = onPage[id];
    else if (kept) { drafts[id] = kept; restored.push(id); }
  }
  return { drafts, restored };
}
