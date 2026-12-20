// @ts-check
// WR-WORD-COUNT-RULE-1 (D-221): canonical IELTS-style Writing word counter,
// matching `backend/services/writing_word_count.py::writing_word_count`.

const WS_RE = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]+/u;
const EM_DASH_RE = /\u2014/gu;
const LETTER_EN_DASH_RE = /(\p{L}\p{M}*)\u2013(?=\p{L})/gu;
const LETTER_OR_NUMBER_RE = /[\p{L}\p{Nd}]/u;

/**
 * Count IELTS Writing words in `text`.
 * @param {unknown} text
 * @returns {number}
 */
export function countWords(text) {
  if (typeof text !== 'string' || !text) return 0;
  const normalized = text
    .normalize('NFC')
    .replace(EM_DASH_RE, ' ')
    .replace(LETTER_EN_DASH_RE, '$1 ');
  let count = 0;
  for (const token of normalized.split(WS_RE)) {
    if (token && LETTER_OR_NUMBER_RE.test(token)) count += 1;
  }
  return count;
}
