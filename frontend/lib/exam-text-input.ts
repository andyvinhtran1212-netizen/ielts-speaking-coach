export const EXAM_TEXT_INPUT_PROPS = {
  autoComplete: 'off',
  spellCheck: false,
  autoCorrect: 'off',
  autoCapitalize: 'off',
} as const;

export const TELEX_WARNING_TEXT =
  'Nếu bàn phím vừa tự thêm dấu ngoài ý muốn, hãy kiểm tra chế độ gõ trước khi nộp.';

// Matches Vietnamese-specific base letters, U+1EA0-1EF9, and single-toned vowels except standalone é/É.
const VIETNAMESE_LETTER_RE = /[đĐăĂâÂêÊôÔơƠưƯ\u1EA0-\u1EF9áàãÁÀÃèÈíìĩÍÌĨóòõÓÒÕúùũÚÙŨýÝ]/;

/** Return true when text contains Vietnamese letters or tone-marked vowels after NFC normalization. */
export function hasVietnameseLetters(text: string): boolean {
  if (typeof text !== 'string' || !text) return false;
  return VIETNAMESE_LETTER_RE.test(text.normalize('NFC'));
}

/**
 * Props for a field whose accepted answers include Vietnamese (D-427): keep the
 * keyboard's spellcheck and autocorrect so Vietnamese typing still works, and
 * show no Telex line there.
 */
export const VIETNAMESE_ANSWER_INPUT_PROPS = {
  autoComplete: 'off',
  autoCapitalize: 'off',
} as const;

/** Return true when any accepted answer string contains Vietnamese letters. */
export function acceptsVietnameseAnswer(accept: unknown): boolean {
  return Array.isArray(accept) && accept.some((value) => typeof value === 'string' && hasVietnameseLetters(value));
}
