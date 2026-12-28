// Pure display-only spelling variant helper (DICT-VARIANT-LABEL-1; mục 171 · D-465).
// Reads only the frontend copy of the hand-curated table; never changes grades or scores.
import SPELLING_VARIANTS from './spelling-variants.json' with { type: 'json' };

/** Canonical UK/US map built from ./spelling-variants.json (both spellings -> pair's first form). */
const VARIANT_CANONICAL = new Map();
for (const pair of SPELLING_VARIANTS.pairs) {
  if (!Array.isArray(pair) || pair.length !== 2) continue;
  const uk = String(pair[0]).toLowerCase();
  const us = String(pair[1]).toLowerCase();
  VARIANT_CANONICAL.set(uk, uk);
  VARIANT_CANONICAL.set(us, uk);
}

/** Single-token numbers: 0–20, tens (30..90), and hundred. Compound 21–99 deferred to step 2. */
const NUMBER_WORD_TO_DIGITS = new Map([
  ['zero', '0'],
  ['one', '1'],
  ['two', '2'],
  ['three', '3'],
  ['four', '4'],
  ['five', '5'],
  ['six', '6'],
  ['seven', '7'],
  ['eight', '8'],
  ['nine', '9'],
  ['ten', '10'],
  ['eleven', '11'],
  ['twelve', '12'],
  ['thirteen', '13'],
  ['fourteen', '14'],
  ['fifteen', '15'],
  ['sixteen', '16'],
  ['seventeen', '17'],
  ['eighteen', '18'],
  ['nineteen', '19'],
  ['twenty', '20'],
  ['thirty', '30'],
  ['forty', '40'],
  ['fifty', '50'],
  ['sixty', '60'],
  ['seventy', '70'],
  ['eighty', '80'],
  ['ninety', '90'],
  ['hundred', '100'],
]);

const ALLOWED_DIGITS = new Set(NUMBER_WORD_TO_DIGITS.values());

/** Same edge punctuation as `_TRAILING_PUNCT` in backend/services/listening_grader.py. */
const EDGE_PUNCTUATION = /^[.,!?;:¿¡…]+|[.,!?;:¿¡…]+$/g;

/** The grader returns words as typed ("centre."); compare them the way its `_normalise_word` does. */
function comparableWord(value) {
  return value.normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .trim()
    .replace(EDGE_PUNCTUATION, '')
    .toLowerCase();
}

function stripDiacritics(value) {
  return value.normalize('NFD').replace(/\p{Mn}/gu, '').normalize('NFC');
}

function numberValueOf(token) {
  if (NUMBER_WORD_TO_DIGITS.has(token)) return NUMBER_WORD_TO_DIGITS.get(token);
  if (ALLOWED_DIGITS.has(token)) return token;
  return null;
}

/**
 * Return true when two single tokens differ ONLY by:
 * 1) diacritics (café / cafe),
 * 2) an approved UK/US spelling pair in spelling-variants.json (centre / center), or
 * 3) a single-token number word vs its digits in 0–20, 30..90, 100 (fifteen / 15).
 *
 * Punctuation at either end is ignored (centre. / center,), as in grading.
 * Never strips apostrophes (Its/It's, Im/I'm -> false) and rejects multi-token
 * strings (do not / don't -> false) and compound 21–99 (twenty-five / 25 -> false).
 *
 * @param {unknown} expected
 * @param {unknown} actual
 * @returns {boolean}
 */
export function spellingVariantOf(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const lowerA = comparableWord(expected);
  const lowerB = comparableWord(actual);
  if (!lowerA || !lowerB || /\s/.test(lowerA) || /\s/.test(lowerB)) return false;
  if (lowerA === lowerB) return false;

  // 1) Diacritics only (apostrophes preserved).
  const foldA = stripDiacritics(lowerA);
  const foldB = stripDiacritics(lowerB);
  if (foldA === foldB) return true;

  // 2) Approved UK/US spelling pair.
  const canonA = VARIANT_CANONICAL.get(foldA);
  const canonB = VARIANT_CANONICAL.get(foldB);
  if (canonA !== undefined && canonA === canonB) return true;

  // 3) Single-token number word <-> digits (0–20, tens 30..90, hundred).
  const numA = numberValueOf(foldA);
  const numB = numberValueOf(foldB);
  if (numA !== null && numB !== null && numA === numB) return true;

  return false;
}
