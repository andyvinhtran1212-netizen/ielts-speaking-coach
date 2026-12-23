import { listeningTranscriptDisplayText } from './listening-review-model.mjs';

const VIETNAMESE_DIACRITICS_RE = /[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/i;
// "/…/" is a pronunciation when it holds a phonetic symbol, or a syllable dot right
// after an unspaced opening slash. So "roughly / approx. /ˈrʌf.li/" loses only the last part.
const IPA_SLASH_RE = /\s*\/(?:(?=\S)(?=[^/\n]*[əɜɪʊɒɔæʌʃʒθðŋˈˌːɑː.])|(?=[^/\n]*[əɜɪʊɒɔæʌʃʒθðŋˈˌːɑ]))[^/\n]+\/\s*/g;
const POS_TAG_RE = /\s*\((?:n|v|adj|adv|phr|phr\.?\s*v|prep|conj|pron|det|idiom|collocation|n\/adj|adj\/n|v\/n|n\/v|plural|pl|sing)\.?\)/gi;
// Only when the brackets hold exactly the label, so a Vietnamese note stays a note.
const POS_TAG_VI_RE = /\s*\((?:cụm(?: (?:từ|danh từ|động từ|tính từ|trạng từ|giới từ))?|danh từ|động từ|tính từ|trạng từ|giới từ|liên từ|đại từ|thành ngữ|số ít|số nhiều)\)/gi;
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
    return splitReviewVocabRows(sol?.vocab_focus || sol?.vocab).length > 0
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
    .replace(POS_TAG_VI_RE, '')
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
  return text;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchHeadwordInSentence(headword, sentence) {
  const cleanWord = String(headword ?? '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
  const cleanSent = String(sentence ?? '').replace(/[’‘]/g, "'");
  if (!cleanWord || !cleanSent) return null;
  const pattern = new RegExp(`(?:^|[^a-zA-Z0-9-])(${escapeRegExp(cleanWord)})(?=$|[^a-zA-Z0-9-])`, 'i');
  const match = pattern.exec(cleanSent);
  if (!match) return null;
  const wordStart = match.index + (match[0].length - match[1].length);
  return { start: wordStart, end: wordStart + match[1].length };
}

function headwordAppearsInSentence(headword, sentence) {
  return matchHeadwordInSentence(headword, sentence) !== null;
}

function capSnippetForHeadword(headword, sentence) {
  if (sentence.length <= 500) return sentence;
  const hit = matchHeadwordInSentence(headword, sentence);
  if (!hit) return null;

  if (hit.end <= 496) {
    const head = `${sentence.slice(0, 497).replace(/\s+\S*$/, '').trim()}…`;
    if (head.length <= 500 && headwordAppearsInSentence(headword, head)) {
      return head;
    }
  }

  const budget = 490;
  const matchLen = hit.end - hit.start;
  if (matchLen >= budget) return null;
  const padBefore = Math.floor((budget - matchLen) / 2);
  let start = Math.max(0, hit.start - padBefore);
  let end = Math.min(sentence.length, start + budget);
  if (end - start < budget) start = Math.max(0, end - budget);
  if (start > 0) {
    const nextSpace = sentence.indexOf(' ', start);
    if (nextSpace !== -1 && nextSpace < hit.start) start = nextSpace + 1;
  }
  if (end < sentence.length) {
    const prevSpace = sentence.lastIndexOf(' ', end);
    if (prevSpace !== -1 && prevSpace >= hit.end) end = prevSpace;
  }
  const core = sentence.slice(start, end).trim();
  const windowed = `${start > 0 ? '…' : ''}${core}${end < sentence.length ? '…' : ''}`;
  return windowed.length <= 500 && headwordAppearsInSentence(headword, windowed) ? windowed : null;
}

function splitCandidateSentences(snippet) {
  const parts = snippet
    .replace(/([.!?])\s+(?=[A-Z0-9“"'(])/g, '$1\n')
    .split('\n')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts : [snippet];
}

/**
 * Pick the cleanest original passage/transcript sentence that actually contains
 * `headword` for `context_sentence`. Never falls back to question `prompt`,
 * and returns `null` when no source sentence mentions `headword` so an unrelated
 * excerpt never overwrites an existing valid context sentence.
 */
export function extractReviewContextSentence(
  headword,
  {
    evidenceQuotes = [],
    evidenceQuote = null,
    sourceExcerpt = null,
    script = null,
    scriptExtract = null,
  } = {},
) {
  if (!headword || !String(headword).trim()) return null;
  const candidates = [
    ...(Array.isArray(evidenceQuotes) ? evidenceQuotes : []),
    evidenceQuote,
    sourceExcerpt,
    script,
    scriptExtract,
  ];
  for (const raw of candidates) {
    const cleaned = cleanSnippet(raw);
    if (!cleaned) continue;
    for (const sentence of splitCandidateSentences(cleaned)) {
      if (headwordAppearsInSentence(headword, sentence)) {
        const capped = capSnippetForHeadword(headword, sentence);
        if (capped) return capped;
      }
    }
    if (headwordAppearsInSentence(headword, cleaned)) {
      const capped = capSnippetForHeadword(headword, cleaned);
      if (capped) return capped;
    }
  }
  return null;
}

/**
 * Normalize a vocabulary card / `word_cards[key]` object into the props
 * expected by `ReviewVocabSaveButton`.
 */
export function wordCardSavePayload(card, fallbackHeadword = '') {
  const headword = typeof card?.headword === 'string' && card.headword.trim()
    ? card.headword.trim()
    : String(fallbackHeadword ?? '').trim();
  const definitionVi = [card?.definition_vi, card?.gloss_vi, card?.definition_en]
    .find((value) => typeof value === 'string' && value.trim().length > 0)?.trim() || null;
  const contextSentence = typeof card?.example === 'string' && card.example.trim()
    ? card.example.trim()
    : null;
  return {
    entry: {
      raw: headword,
      headword,
      definitionVi,
    },
    contextSentence,
  };
}
