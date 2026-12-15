export const EXAM_TEXT_INPUT_PROPS = {
  autoComplete: 'off',
  spellCheck: false,
  autoCorrect: 'off',
  autoCapitalize: 'off',
} as const;

export const TELEX_WARNING_TEXT =
  'Nếu bạn đang bật gõ tiếng Việt (Telex), hãy tắt đi: đáp án tiếng Anh không có dấu.';

// Matches Vietnamese-specific base letters, U+1EA0-1EF9, and single-toned vowels except standalone é/É.
const VIETNAMESE_LETTER_RE = /[đĐăĂâÂêÊôÔơƠưƯ\u1EA0-\u1EF9áàãÁÀÃèÈíìĩÍÌĨóòõÓÒÕúùũÚÙŨýÝ]/;

/** Return true when text contains Vietnamese letters or tone-marked vowels after NFC normalization. */
export function hasVietnameseLetters(text: string): boolean {
  if (typeof text !== 'string' || !text) return false;
  return VIETNAMESE_LETTER_RE.test(text.normalize('NFC'));
}
