/**
 * Plain text of a sentence that marks bold words with paired `**`: for a
 * saved copy or a string comparison. For a one-line sentence it takes the pairs `InlineBold` shows
 * as bold; an unpaired mark stays as typed.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripBoldMarks(text) {
  return text.replace(/\*\*([^\n]*?)\*\*/g, (match, inner) => (inner.trim() ? inner : match));
}
