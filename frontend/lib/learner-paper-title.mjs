// The copy of a paper made for one mock exam carries this mark at the end of its
// title (migrations 315, 316). Admins need it to tell the copy from the source;
// a learner only sees the name of the test.
const EXAM_COPY_MARK = /(?:\s*\(bản riêng cho kỳ thi\)\s*)+$/u;

/**
 * @param {unknown} title
 * @param {string} [fallback] used when nothing but the mark is left
 * @returns {string}
 */
export function learnerPaperTitle(title, fallback = '') {
  return String(title ?? '').replace(EXAM_COPY_MARK, '') || fallback;
}
