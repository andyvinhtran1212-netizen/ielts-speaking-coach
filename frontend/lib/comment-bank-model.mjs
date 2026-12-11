// Pure helpers for TEACHER-COMMENT-BANK-1 (D-102 #64).
// Browser-only localStorage persistence + cursor insertion + JSON export/import.

export const COMMENT_BANK_STORAGE_PREFIX = 'aver.commentBank';
export const COMMENT_BANK_LOCAL_NOTICE =
  'Câu mẫu chỉ lưu trên máy này. Không lưu tên học viên vào câu mẫu.';
export const COMMENT_BANK_TOO_LONG_ERROR = 'Câu mẫu dài hơn chỗ còn lại.';
export const COMMENT_BANK_CHANGE_EVENT = 'aver-comment-bank-change';

/**
 * Build an account- and scope-isolated localStorage key:
 * `aver.commentBank.<accountId>.<scope>`.
 *
 * @param {string | null | undefined} accountId
 * @param {string} scope
 * @returns {string}
 */
export function commentBankStorageKey(accountId, scope) {
  const safeAccount = typeof accountId === 'string' && accountId.trim()
    ? accountId.trim()
    : 'anon';
  const safeScope = typeof scope === 'string' && scope.trim()
    ? scope.trim()
    : 'default';
  return `${COMMENT_BANK_STORAGE_PREFIX}.${safeAccount}.${safeScope}`;
}

/**
 * Normalize and deduplicate a list of comment strings, preserving order.
 *
 * @param {unknown} rawList
 * @returns {string[]}
 */
export function normalizeCommentList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Parse stored JSON string safely; malformed payloads return `[]`.
 *
 * @param {string | null | undefined} rawJson
 * @returns {string[]}
 */
export function parseStoredCommentBank(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (Array.isArray(parsed)) return normalizeCommentList(parsed);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) {
      return normalizeCommentList(parsed.items);
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * @param {Storage | null | undefined} storage
 * @param {string} key
 * @returns {string[]}
 */
export function readCommentBank(storage, key) {
  if (!storage || !key) return [];
  try {
    return parseStoredCommentBank(storage.getItem(key));
  } catch {
    return [];
  }
}

/**
 * @param {Storage | null | undefined} storage
 * @param {string} key
 * @param {string[]} items
 * @returns {boolean}
 */
export function writeCommentBank(storage, key, items) {
  if (!storage || !key) return false;
  try {
    storage.setItem(key, JSON.stringify(normalizeCommentList(items)));
    return true;
  } catch {
    return false;
  }
}

/**
 * Filter saved comments by case-insensitive substring query.
 *
 * @param {readonly string[]} items
 * @param {string} query
 * @returns {string[]}
 */
export function filterComments(items, query) {
  const list = Array.isArray(items) ? items : [];
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!q) return [...list];
  return list.filter((item) => item.toLowerCase().includes(q));
}

/**
 * Merge a single candidate comment into `existing`, ignoring blanks/duplicates.
 *
 * @param {readonly string[]} existing
 * @param {string} rawCandidate
 * @returns {{ items: string[], added: boolean, error: string }}
 */
export function addCommentItem(existing, rawCandidate) {
  const current = normalizeCommentList(existing);
  const candidate = typeof rawCandidate === 'string' ? rawCandidate.trim() : '';
  if (!candidate) {
    return {
      items: current,
      added: false,
      error: 'Hãy chọn hoặc nhập nội dung nhận xét trước khi lưu làm mẫu.',
    };
  }
  if (current.includes(candidate)) {
    return { items: current, added: false, error: '' };
  }
  return { items: [...current, candidate], added: true, error: '' };
}

/**
 * Extract highlighted selection from a textarea, or full trimmed value if none.
 *
 * @param {string} value
 * @param {number | null | undefined} selectionStart
 * @param {number | null | undefined} selectionEnd
 * @returns {string}
 */
export function extractSelectionOrValue(value, selectionStart, selectionEnd) {
  const text = typeof value === 'string' ? value : '';
  if (
    Number.isInteger(selectionStart)
    && Number.isInteger(selectionEnd)
    && /** @type {number} */ (selectionStart) >= 0
    && /** @type {number} */ (selectionEnd) > /** @type {number} */ (selectionStart)
    && /** @type {number} */ (selectionEnd) <= text.length
  ) {
    const selected = text.slice(
      /** @type {number} */ (selectionStart),
      /** @type {number} */ (selectionEnd),
    ).trim();
    if (selected) return selected;
  }
  return text.trim();
}

/**
 * Insert `insertText` at `[selectionStart, selectionEnd]` inside `currentValue`.
 * Never truncates when exceeding `maxLength`: rejects and returns error copy.
 *
 * @param {{
 *   currentValue?: string,
 *   insertText?: string,
 *   selectionStart?: number | null,
 *   selectionEnd?: number | null,
 *   maxLength?: number | null,
 * }} [params]
 * @returns {{ ok: boolean, error: string, nextValue: string, nextCursor: number }}
 */
export function insertCommentAtCursor({
  currentValue = '',
  insertText = '',
  selectionStart = null,
  selectionEnd = null,
  maxLength = null,
} = {}) {
  const text = typeof currentValue === 'string' ? currentValue : '';
  const snippet = typeof insertText === 'string' ? insertText : '';
  const len = text.length;
  const start = Number.isInteger(selectionStart) && /** @type {number} */ (selectionStart) >= 0 && /** @type {number} */ (selectionStart) <= len
    ? /** @type {number} */ (selectionStart)
    : len;
  const end = Number.isInteger(selectionEnd) && /** @type {number} */ (selectionEnd) >= start && /** @type {number} */ (selectionEnd) <= len
    ? /** @type {number} */ (selectionEnd)
    : start;

  const nextValue = text.slice(0, start) + snippet + text.slice(end);
  if (typeof maxLength === 'number' && maxLength > 0 && nextValue.length > maxLength) {
    return {
      ok: false,
      error: COMMENT_BANK_TOO_LONG_ERROR,
      nextValue: text,
      nextCursor: start,
    };
  }

  return {
    ok: true,
    error: '',
    nextValue,
    nextCursor: start + snippet.length,
  };
}

/**
 * Serialize comment bank as pretty JSON for file export.
 *
 * @param {readonly string[]} items
 * @returns {string}
 */
export function exportCommentBankJson(items) {
  return JSON.stringify(normalizeCommentList(items), null, 2);
}

/**
 * Parse imported JSON and merge with `existing` while dropping duplicates.
 * Invalid JSON or wrong shape fails cleanly with Vietnamese error and preserves `existing`.
 *
 * @param {readonly string[]} existing
 * @param {string} rawJson
 * @returns {{ ok: boolean, items: string[], addedCount: number, error: string }}
 */
export function importCommentBankJson(existing, rawJson) {
  const current = normalizeCommentList(existing);
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return {
      ok: false,
      items: current,
      addedCount: 0,
      error: 'Tệp JSON trống hoặc không hợp lệ. Kho câu mẫu cũ vẫn được giữ nguyên.',
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      ok: false,
      items: current,
      addedCount: 0,
      error: 'Tệp JSON không hợp lệ. Kho câu mẫu cũ vẫn được giữ nguyên.',
    };
  }

  const candidateArray = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.items)
      ? parsed.items
      : null;

  if (!candidateArray) {
    return {
      ok: false,
      items: current,
      addedCount: 0,
      error: 'Định dạng JSON không đúng danh sách câu mẫu. Kho cũ vẫn được giữ nguyên.',
    };
  }

  const incoming = normalizeCommentList(candidateArray);
  const seen = new Set(current);
  const merged = [...current];
  let addedCount = 0;
  for (const entry of incoming) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
    addedCount += 1;
  }

  return {
    ok: true,
    items: merged,
    addedCount,
    error: '',
  };
}
