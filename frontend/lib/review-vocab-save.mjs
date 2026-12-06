import { listeningTranscriptDisplayText } from './listening-review-model.mjs';

const VIETNAMESE_DIACRITICS_RE = /[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/i;
const IPA_SLASH_RE = /\s*\/(?=[^/\n]*[əɜɪʊɒɔæʌʃʒθðŋˈˌːɑː.])[^/\n]+\/\s*/g;
const POS_TAG_RE = /\s*\((?:n|v|adj|adv|phr|phr\.?\s*v|prep|conj|pron|det|idiom|collocation|n\/adj|adj\/n|v\/n|n\/v|plural|pl|sing)\.?\)/gi;
const ENTRY_SIGNAL_RE = /(?:=|—|\s+–\s+|\*\*[^*]+\*\*|`[^`]+`|\/[^/\s]+\/)/;

function hasVocabEntrySignal(part) {
  return ENTRY_SIGNAL_RE.test(part) || /^[A-Za-z][A-Za-z\s'-]{0,60}:\s+\S/.test(part);
}

/**
 * Split Reading/Listening/Cambridge vocabulary fields into individual entries
 * while keeping Vietnamese gloss clauses separated by `; ` inside a single
 * bullet intact.
 */
export function splitReviewVocabRows(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  const raw = String(value ?? '').replace(/```/g, '').trim();
  if (!raw) return [];
  const rows = [];
  for (const line of raw.split(/\n+|\s+·\s+/)) {
    const cleaned = line.trim().replace(/^[-•*]\s+/, '').trim();
    if (!cleaned) continue;
    const semiParts = cleaned.split(/;\s+/);
    if (semiParts.length > 1) {
      // Keep a single bullet entry intact when `; ` only separates English and
      // Vietnamese glosses after `—`/`=` (and the trailing piece is not another term).
      const firstHasDefinitionSep = /(?:=|—|\s+–\s+)/.test(semiParts[0]);
      const restAreNewEntries = semiParts.slice(1).every(hasVocabEntrySignal);
      if (!firstHasDefinitionSep || restAreNewEntries) {
        for (const part of semiParts) {
          const trimmedPart = part.trim().replace(/^[-•*]\s+/, '').trim();
          if (trimmedPart) rows.push(trimmedPart);
        }
        continue;
      }
    }
    rows.push(cleaned);
  }
  return rows;
}

/**
 * Returns true if any review item carries vocabulary content so the workspace
 * only queries `/api/vocabulary/bank/stats` when save buttons can actually render.
 */
export function hasAnyReviewVocab(reviewItems) {
  if (!Array.isArray(reviewItems)) return false;
  return reviewItems.some((item) => {
    const sol = item?.solution;
    const webVocab = item?.web_explanation_object?.explanation?.vocabulary;
    return splitReviewVocabRows(sol?.vocab_focus ?? sol?.vocab).length > 0
      || splitReviewVocabRows(webVocab).length > 0;
  });
}

/**
 * Extract `{ raw, headword, definitionVi }` from a review vocabulary row.
 * Returns `headword: ''` when the row is a pure prose note rather than an
 * English vocabulary item (or exceeds the DB `VARCHAR(100)` headword limit).
 */
export function parseReviewVocabEntry(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^[-•*]\s+/, '').trim();
  if (!cleaned) return { raw: '', headword: '', definitionVi: null };

  let termPart = cleaned;
  let defPart = '';
  const eqMatch = cleaned.match(/^(.*?)\s*(?:=|—|\s+–\s+)\s*(.+)$/);
  if (eqMatch) {
    termPart = eqMatch[1];
    defPart = eqMatch[2];
  } else {
    const colonMatch = cleaned.match(/^([^:]{1,120}):\s+(.+)$/);
    if (colonMatch) {
      termPart = colonMatch[1];
      defPart = colonMatch[2];
    }
  }

  const headword = termPart
    .replace(/[*`]/g, '')
    .replace(IPA_SLASH_RE, ' ')
    .replace(POS_TAG_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,:;]+$/, '')
    .trim();

  if (
    !headword
    || headword.length > 100
    || !/[a-zA-Z]/.test(headword)
    || VIETNAMESE_DIACRITICS_RE.test(headword)
  ) {
    return { raw: cleaned, headword: '', definitionVi: null };
  }

  const definitionClean = defPart
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    raw: cleaned,
    headword,
    definitionVi: definitionClean || null,
  };
}

function cleanSnippet(value) {
  let text = String(value ?? '')
    .replace(/```/g, '')
    .replace(/^\s*\[[MFN]\d*\]\s*$/gm, '')
    .trim();
  if (!text || text === '(see summary above)') return '';
  text = listeningTranscriptDisplayText(text, false)
    .replace(/\(Q\d+\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('“') && text.endsWith('”')))
    && text.length > 2
  ) {
    const inner = text.slice(1, -1).trim();
    if (inner && !inner.includes('"')) text = inner;
  }
  if (text.length > 500) {
    text = `${text.slice(0, 497).replace(/\s+\S*$/, '').trim()}…`;
  }
  return text;
}

/**
 * Pick the cleanest original passage/transcript sentence for `context_sentence`.
 */
export function extractReviewContextSentence({
  evidenceQuote = null,
  sourceExcerpt = null,
  script = null,
  scriptExtract = null,
  prompt = null,
} = {}) {
  for (const candidate of [evidenceQuote, sourceExcerpt, script, scriptExtract, prompt]) {
    const cleaned = cleanSnippet(candidate);
    if (cleaned) return cleaned;
  }
  return null;
}
