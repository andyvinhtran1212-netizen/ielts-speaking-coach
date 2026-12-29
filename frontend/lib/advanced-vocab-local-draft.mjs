// ADV-VOCAB-ANSWERS-LOST-1 (item 626): the answers a learner has typed in an
// Advanced Vocabulary lesson and not sent yet, kept on this device.
//
// The server holds no draft for this lesson, so this copy is the only one. That
// is why it differs from lib/writing-local-draft.mjs: localStorage instead of
// sessionStorage, and seven days instead of one (20 sentences take several
// sittings). It has its own prefix so the Writing recovery list never shows it.
//
// Rules:
// - Keyed by account, bank, assignment item and part. Never read for another account.
// - A write merges the questions this tab changed into the stored copy, so two
//   open tabs do not erase each other's answers.
// - Storage failures never throw. The caller learns whether the copy was kept.

// auth-sign-out-state.js clears the same prefix on every sign-out path.
const PREFIX = 'aver:advanced-vocab-draft:v1:';
export const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DRAFT_MAX_CHARS = 600;
/** The API refuses a longer `duration_sec` (backend/routers/advanced_vocab.py). */
export const DURATION_MAX_SECONDS = 12 * 60 * 60;

const ownerPrefix = (accountId) => PREFIX + encodeURIComponent(accountId) + ':';

function keyOf(scope, part) {
  const { accountId, bankId, itemId } = scope || {};
  if (![accountId, bankId, itemId, part].every((id) => typeof id === 'string' && id !== '')) return null;
  return ownerPrefix(accountId) + [bankId, itemId, part].map(encodeURIComponent).join(':');
}

const seconds = (value) => (Number.isFinite(value) ? Math.max(0, Math.min(DURATION_MAX_SECONDS, Math.round(value))) : 0);

function isAnswer(value) {
  if (typeof value === 'string') return value.trim() !== '' && value.length <= DRAFT_MAX_CHARS;
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

/** Keeps real answers only; blank ones and anything of another type are left out. */
function answersOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .map(([id, answer]) => [id, typeof answer === 'string' ? answer.slice(0, DRAFT_MAX_CHARS) : answer])
    .filter(([, answer]) => isAnswer(answer)));
}

export const hasAnswers = (answers) => Object.keys(answersOf(answers)).length > 0;

function parse(raw, now) {
  let copy;
  try { copy = JSON.parse(raw); } catch { return null; }
  if (!copy || typeof copy !== 'object' || !Number.isFinite(copy.savedAt)) return null;
  if (now - copy.savedAt > DRAFT_MAX_AGE_MS || copy.savedAt > now + 60000) return null;
  const answers = Object.fromEntries(Object.entries(
    copy.answers && typeof copy.answers === 'object' && !Array.isArray(copy.answers) ? copy.answers : {},
  ).filter(([, answer]) => isAnswer(answer)));
  return Object.keys(answers).length ? { answers, seconds: seconds(copy.seconds), savedAt: copy.savedAt } : null;
}

/** The kept copy, or null when there is none or it is malformed or too old. */
export function readDraft(storage, scope, part, now = Date.now()) {
  const key = keyOf(scope, part);
  if (!storage || !key) return null;
  try { return parse(storage.getItem(key), now); } catch { return null; }
}

/**
 * Merges `changed` into the stored copy; `answers` is used whole when nothing is stored.
 * Returns 'kept', 'empty' (every answer was erased, the copy is gone) or 'failed'.
 */
export function writeDraft(storage, scope, part, { changed, answers, seconds: spent = 0, now = Date.now() }) {
  const key = keyOf(scope, part);
  if (!storage || !key) return 'failed';
  try {
    const stored = readDraft(storage, scope, part, now);
    const next = answersOf(stored ? { ...stored.answers, ...changed } : answers);
    if (!Object.keys(next).length) {
      storage.removeItem(key);
      return 'empty';
    }
    storage.setItem(key, JSON.stringify({ answers: next, seconds: Math.max(stored?.seconds || 0, seconds(spent)), savedAt: now }));
    return 'kept';
  } catch {
    return 'failed';
  }
}

/** Adds working time to a copy that exists; its answers and its age stay as they are. */
export function writeDraftSeconds(storage, scope, part, spent, now = Date.now()) {
  const stored = readDraft(storage, scope, part, now);
  if (!stored || seconds(spent) <= stored.seconds) return;
  try { storage.setItem(keyOf(scope, part), JSON.stringify({ ...stored, seconds: seconds(spent) })); } catch { /* optional */ }
}

export function dropDraft(storage, scope, part) {
  const key = keyOf(scope, part);
  if (!storage || !key) return;
  try { storage.removeItem(key); } catch { /* optional */ }
}

function removeWhere(storage, matches) {
  if (!storage) return;
  try {
    const names = [];
    for (let i = 0; i < storage.length; i += 1) {
      const name = storage.key(i);
      if (name && name.startsWith(PREFIX) && matches(name)) names.push(name);
    }
    for (const name of names) storage.removeItem(name);
  } catch { /* optional: sign-in and opening a lesson must proceed */ }
}

/** Removes copies of any lesson that are too old or unreadable. */
export function dropExpiredDrafts(storage, now = Date.now()) {
  removeWhere(storage, (name) => !parse(storage.getItem(name), now));
}

/** Removes every copy that does not belong to `keepAccountId`; all of them when it is null. */
export function clearForeignDrafts(storage, keepAccountId = null) {
  const keep = typeof keepAccountId === 'string' && keepAccountId !== '' ? ownerPrefix(keepAccountId) : null;
  removeWhere(storage, (name) => !(keep && name.startsWith(keep)));
}
