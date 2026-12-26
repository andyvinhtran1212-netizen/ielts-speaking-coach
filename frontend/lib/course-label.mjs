// COURSE-LABEL-NO-DOUBLE-1 (D-362) + STAGE-HEADING-DEDUP-1 (D-377).
//
// Course and stage titles are admin data and sometimes already carry the word
// the UI used to prepend ("Khoá IELTS Nền tảng", "Chặng 1 · Nền tảng"), which
// produced "Khoá Khoá …" and "Chặng 1 · Chặng 1 · …". These helpers add the
// word only when the title does not already start with it. Titles are never
// rewritten in the data.
//
// Keep courseLabel identical to backend/services/course_label.py; both tests
// read the shared cases in frontend/tests/fixtures/course-label-cases.json.

// "khoá" / "khóa" (both accent placements), any case, followed by the end or a
// non-word character — so "Khoáng sản" is not taken for the prefix.
const COURSE_PREFIX = /^kh(?:oá|óa)(?![\p{L}\p{M}\p{N}_])/iu;

/**
 * @param {unknown} title
 * @param {{ capital?: boolean }} [options] capital: the label starts a sentence.
 * @returns {string}
 */
export function courseLabel(title, { capital = false } = {}) {
  const clean = typeof title === 'string' ? title.normalize('NFC').trim() : '';
  const word = capital ? 'Khoá' : 'khoá';
  if (!clean) return `${word} học`;
  if (COURSE_PREFIX.test(clean)) return clean;
  return `${word} ${clean}`;
}

// What may follow "Chặng {no}" in a title that already names it: the end, or
// one of · : - – — . (a "." followed by a digit is a decimal, not a separator).
const STAGE_TAIL = '\\s*(?:$|[·:\\-–—]|\\.(?!\\p{N}))';

/**
 * Heading for a course stage: "Chặng {no} · {title}", unless the title already
 * opens with "Chặng {no}" (any case, any run of spaces incl. NBSP) followed by
 * the end or one of · : - – — . — then the title is kept as is. A title naming
 * a different number is still prefixed on purpose, so wrong data shows.
 *
 * @param {unknown} no
 * @param {unknown} title
 * @returns {string} "" when there is neither a number nor a title.
 */
export function stageHeading(no, title) {
  const clean = typeof title === 'string' ? title.normalize('NFC').trim() : '';
  // Like the old `stage.no ? … : null`: 0, '' and non-numbers mean "no number".
  const num = (typeof no === 'number' && no) || (typeof no === 'string' && no.trim()) ? String(no).trim() : '';
  if (!num) return clean;
  if (!clean) return `Chặng ${num}`;
  const escaped = num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`^chặng[\\s\\u00a0]+${escaped}(?![\\p{N}])${STAGE_TAIL}`, 'iu');
  return named.test(clean) ? clean : `Chặng ${num} · ${clean}`;
}
