// @ts-check
const MAX_DESCRIPTION_LENGTH = 160;
const MAX_BODY_BEFORE_ELLIPSIS = MAX_DESCRIPTION_LENGTH - 1;
const TRAILING_HANGING_PUNCTUATION = /[\s,;:.!?–—\-(\[{"'«“‘/\\]+$/u;

/** @param {unknown} title */
export function defaultGrammarMetaDescription(title) {
  const label = typeof title === 'string' ? title : String(title ?? '');
  return (
    `Học ${label} để cải thiện IELTS Speaking và Writing. ` +
    'Ví dụ thực tế, bài tập, và lời giải thích dễ hiểu.'
  );
}

/**
 * Slice up to `limit` UTF-16 code units without breaking a surrogate pair or
 * leaving a combining mark separated at the cut boundary.
 * @param {string} text
 * @param {number} limit
 */
function safeSlice(text, limit) {
  if (text.length <= limit) return text;
  let end = limit;
  const codeAtEnd = text.charCodeAt(end);
  if (codeAtEnd >= 0xdc00 && codeAtEnd <= 0xdfff && end > 0) end -= 1;
  while (end > 0 && /\p{M}/u.test(text[end])) {
    end -= 1;
    const prev = text.charCodeAt(end);
    if (prev >= 0xdc00 && prev <= 0xdfff && end > 0) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Build a Grammar Wiki article meta description from its summary (<= 160 chars),
 * falling back to the legacy template only when summary is missing or blank.
 * @param {unknown} summary
 * @param {unknown} title
 */
export function grammarMetaDescription(summary, title) {
  if (typeof summary !== 'string') return defaultGrammarMetaDescription(title);
  const normalized = summary.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!normalized) return defaultGrammarMetaDescription(title);
  if (normalized.length <= MAX_DESCRIPTION_LENGTH) return normalized;

  const window = normalized.slice(0, MAX_DESCRIPTION_LENGTH);
  const lastSpace = window.lastIndexOf(' ');
  const rawCut = lastSpace > 0 ? normalized.slice(0, lastSpace) : safeSlice(normalized, MAX_BODY_BEFORE_ELLIPSIS);
  const trimmed = rawCut.replace(TRAILING_HANGING_PUNCTUATION, '');
  const body = trimmed || safeSlice(normalized, MAX_BODY_BEFORE_ELLIPSIS);
  return `${body}…`;
}
