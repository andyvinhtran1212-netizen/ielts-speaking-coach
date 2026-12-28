// READING-ROOM-NOTE-1: the learner's own notes on a passage of the Reading exam room.
// Kept apart from the highlights (`reading-hl:`), whose writer drops unknown fields. Same life:
// sessionStorage only, per attempt, gone when the attempt ends. Never sent to the server or logged.
import { clearHighlightStore } from './reading-highlight-model.mjs';

export const READING_NOTES_STORAGE_PREFIX = 'reading-notes:';
export const READING_NOTE_MAX_LENGTH = 500;

export function readingNotesStorageKey(attemptId) {
  return `${READING_NOTES_STORAGE_PREFIX}${String(attemptId ?? '').trim()}`;
}

function cleanNote(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { id, start, end, len } = raw;
  if (typeof id !== 'string' || !id || typeof raw.text !== 'string') return null;
  if (![start, end, len].every(Number.isInteger) || start < 0 || end <= start || end > len) return null;
  const text = raw.text.trim().slice(0, READING_NOTE_MAX_LENGTH);
  return text ? { id, start, end, len, text } : null;
}

/** Notes in the order of the text; a broken entry is left out, the others stay. */
export function cleanNotes(list) {
  return (Array.isArray(list) ? list : []).map(cleanNote).filter(Boolean)
    .sort((a, b) => (a.start - b.start) || (a.end - b.end));
}

export function readNotesStore(storage, attemptId) {
  const id = String(attemptId ?? '').trim();
  if (!storage || !id) return {};
  try {
    const scopes = JSON.parse(storage.getItem(readingNotesStorageKey(id)) || 'null')?.scopes;
    if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)) return {};
    const out = {};
    for (const [scopeKey, list] of Object.entries(scopes)) {
      const notes = /^p:.+$/.test(scopeKey) ? cleanNotes(list) : [];
      if (notes.length) out[scopeKey] = notes;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeNotesStore(storage, attemptId, scopes) {
  const id = String(attemptId ?? '').trim();
  if (!storage || !id) return;
  const kept = Object.fromEntries(Object.entries(scopes || {}).filter(([, list]) => list.length));
  try {
    if (Object.keys(kept).length) storage.setItem(readingNotesStorageKey(id), JSON.stringify({ v: 1, scopes: kept }));
    else storage.removeItem(readingNotesStorageKey(id));
  } catch {
    /* sessionStorage unavailable or full: the notes stay in memory for this tab */
  }
}

/** Adds the note, or replaces the one with the same id. Pure. */
export function putNote(notes, note) {
  return cleanNotes([...(notes || []).filter((item) => item.id !== note.id), note]);
}

/** Everything a learner left on the paper of one attempt: highlights and notes end together. */
export function clearReadingMarks(storage, attemptId) {
  clearHighlightStore(storage, attemptId);
  const id = String(attemptId ?? '').trim();
  if (!storage || !id) return;
  try { storage.removeItem(readingNotesStorageKey(id)); } catch { /* ignore storage errors */ }
}
