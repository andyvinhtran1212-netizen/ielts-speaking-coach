import { parseReviewVocabEntry } from './review-vocab-save.mjs';
import { countWords } from './writing-word-count.mjs';

export const WRITING_TASK_LABELS = Object.freeze({
  task1_academic: 'Task 1 (Academic)',
  task1_general: 'Task 1 (General)',
  task2: 'Task 2',
});

export function formatWritingDate(value) {
  if (!value) return '';
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('vi-VN', {
    day: '2-digit', month: '2-digit', year: 'numeric',
  });
}

export function countWritingWords(value) {
  return countWords(typeof value === 'string' ? value : value == null ? '' : String(value));
}

export function classifyWritingResult(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const essay = data.essay || data;
  const feedback = data.feedback || null;

  if (essay?.is_flagged) return { kind: 'flagged', essay, feedback: null };
  if (essay?.status === 'delivered' && !feedback && data.feedback_unavailable === true) {
    return { kind: 'error', message: 'Chưa tải được nhận xét của bài này. Bài và nhận xét vẫn được giữ. Hãy thử lại.' };
  }
  if (essay?.status !== 'delivered' || !feedback) {
    return { kind: 'not-delivered', essay, feedback: null };
  }
  return {
    kind: 'ready',
    essay,
    feedback,
    instructorNote: data.instructor_note || '',
    feedbackJson: feedback.feedback_json || {},
  };
}

export function writingBandLabel(feedback, feedbackJson) {
  const value = feedback?.overall_band_score ?? feedbackJson?.overallBandScore;
  return value == null ? 'Band —' : `Band ${Number(value).toFixed(1)}`;
}

function normalizeFixKey(value) {
  return typeof value === 'string'
    ? value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
    : '';
}

// The grader writes `criterion` as free text ("Grammatical Range", "GRA",
// "Từ vựng" …); map it to the criteriaFeedback key that holds its band.
const FIX_CRITERION_KEYWORDS = [
  ['grammaticalRange', ['grammar', 'grammatical', 'ngữ pháp'], ['gra']],
  ['lexicalResource', ['lexical', 'vocab', 'từ vựng'], ['lr']],
  ['coherenceCohesion', ['coherence', 'cohesion', 'mạch lạc', 'liên kết'], ['cc']],
  ['mainCriterion', ['task', 'achievement', 'response'], ['tr', 'ta']],
];

function fixCriterionBand(criterion, criteriaFeedback) {
  const text = normalizeFixKey(criterion);
  if (!text) return null;
  const entry = FIX_CRITERION_KEYWORDS.find(([, words, abbrs]) =>
    abbrs.includes(text) || words.some((word) => text.includes(word)));
  const band = entry ? criteriaFeedback?.[entry[0]]?.bandScore : null;
  return typeof band === 'number' && Number.isFinite(band) ? band : null;
}

const ESSAY_QUOTE_PUNCT = {
  '\u2019': "'", '\u2018': "'", '\u02BC': "'", '\u2032': "'",
  '\u201C': '"', '\u201D': '"', '\u201E': '"',
  '\u00AB': '"', '\u00BB': '"',
  '\u2013': '-', '\u2014': '-', '\u2015': '-', '\u2212': '-',
  '\u2010': '-', '\u2011': '-', '\u2012': '-',
  '\u200B': '', '\u200C': '', '\u200D': '', '\uFEFF': '', '\u00AD': '',
};

function normalizeEssayQuote(value) {
  if (typeof value !== 'string') return '';
  let folded = '';
  for (const ch of value.normalize('NFKC')) {
    folded += ESSAY_QUOTE_PUNCT[ch] ?? ch;
  }
  return folded.replace(/\s+/g, ' ').trim().toLowerCase();
}

function stripEdgePunctuation(quote) {
  const stripped = quote.replace(/^[ ,.;:!?]+|[ ,.;:!?]+$/g, '');
  return stripped || quote;
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function isWordChar(ch) {
  return Boolean(ch) && WORD_CHAR_RE.test(ch);
}

function prevCodePoint(text, index) {
  if (index <= 0) return '';
  const slice = text.slice(Math.max(0, index - 2), index);
  const chars = Array.from(slice);
  return chars[chars.length - 1] || '';
}

function nextCodePoint(text, index) {
  if (index >= text.length) return '';
  return Array.from(text.slice(index, index + 2))[0] || '';
}

function findQuoteOccurrence(normalizedEssay, quote, fromIndex = 0) {
  if (!quote) return -1;
  const quoteChars = Array.from(quote);
  const checkStart = isWordChar(quoteChars[0]);
  const checkEnd = isWordChar(quoteChars[quoteChars.length - 1]);
  let pos = normalizedEssay.indexOf(quote, fromIndex);
  while (pos !== -1) {
    const startOk = !checkStart || !isWordChar(prevCodePoint(normalizedEssay, pos));
    const end = pos + quote.length;
    const endOk = !checkEnd || !isWordChar(nextCodePoint(normalizedEssay, end));
    if (startOk && endOk) return pos;
    pos = normalizedEssay.indexOf(quote, pos + 1);
  }
  return -1;
}

// G12-B0a / G3-6a "N việc cần sửa trước": at most `limit` groups of
// mistakeAnalysis by mistakeType whose `original` quote actually appears in
// `essayText` (matching backend grounding: NFKC, quote/hyphen/zero-width
// folding, whitespace collapse, case folding, edge [,.;:!?] stripping,
// word-boundary checks at word-character ends, and unique occurrence
// consumption per group); weakest criterion band first, then larger group, then
// first appearance. Never falls back to areasForImprovement.
export function writingTopFixes(feedbackJson, essayText = '', limit = 3) {
  const normalizedEssay = normalizeEssayQuote(essayText);
  if (!normalizedEssay) return [];
  const fj = feedbackJson && typeof feedbackJson === 'object' ? feedbackJson : {};
  const groups = new Map();
  const nextSearchFrom = new Map();
  (Array.isArray(fj.mistakeAnalysis) ? fj.mistakeAnalysis : []).forEach((mistake) => {
    if (!mistake || typeof mistake !== 'object') return;
    const key = normalizeFixKey(mistake.mistakeType);
    if (!key) return;
    const rawQuote = normalizeEssayQuote(mistake.original);
    if (!rawQuote) return;
    const quote = stripEdgePunctuation(rawQuote);
    const matchKey = `${key}\0${quote}`;
    const from = nextSearchFrom.get(matchKey) ?? 0;
    const matchPos = findQuoteOccurrence(normalizedEssay, quote, from);
    if (matchPos === -1) return;
    nextSearchFrom.set(matchKey, matchPos + quote.length);
    const group = groups.get(key);
    if (group) {
      group.count += 1;
      return;
    }
    groups.set(key, {
      first: mistake,
      count: 1,
      order: groups.size,
      band: fixCriterionBand(mistake.criterion, fj.criteriaFeedback),
    });
  });

  return [...groups.values()]
    .sort((a, b) => {
      if (a.band !== b.band) {
        if (a.band == null) return 1;
        if (b.band == null) return -1;
        return a.band - b.band;
      }
      return b.count - a.count || a.order - b.order;
    })
    .slice(0, limit)
    .map(({ first, count }) => {
      const suggestion = typeof first.suggestion === 'string' ? first.suggestion.trim() : '';
      const explanation = typeof first.explanation === 'string' ? first.explanation.trim() : '';
      const example = first.original.trim();
      return {
        kind: 'mistake',
        title: first.mistakeType.trim(),
        detail: suggestion || explanation,
        example,
        count,
      };
    });
}

export function essayTaskToTipTask(taskType) {
  if (taskType === 'task2') return 'task_2';
  if (taskType === 'task1_academic' || taskType === 'task1_general') return 'task_1';
  return null;
}

export function selectWritingTips(tips, taskType, limit = 3) {
  const wanted = essayTaskToTipTask(taskType);
  return (Array.isArray(tips) ? tips : [])
    .filter((tip) => tip?.task_type === wanted || tip?.task_type === 'both')
    .slice(0, limit);
}

export function writingTipPreview(markdown, limit = 110) {
  const text = String(markdown || '')
    .replace(/[#>*_`~\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > limit ? `${text.slice(0, limit).trim()}…` : text;
}

// WR-REGRADE-ONLINE-COPY-1 (D-336 P5 a): an online buyer's essay asks Aver,
// not a teacher, and is answered within 3 calendar days. "Online" = the essay
// carries a review_mode ('ai_instant' / 'teacher_review'; the class flow
// stores null) or its credit came from an online course. Class or unknown
// essays keep the teacher copy. "3 ngày" must change if the internal regrade
// alert (`regrade_hours`) is ever set above 72 hours.
export function isOnlineWritingEssay(essay) {
  const mode = essay?.review_mode;
  return (typeof mode === 'string' && mode !== '') || essay?.credit_source === 'online';
}

export function regradeRequestCopy(essay) {
  if (isOnlineWritingEssay(essay)) {
    return {
      online: true,
      button: 'Gửi thắc mắc về điểm cho Aver',
      buttonTitle: 'Gửi thắc mắc về điểm của bài này cho Aver',
      note: 'Trả lời trong 3 ngày · Mỗi bài được gửi 1 lần',
      reviewer: 'Aver',
    };
  }
  return {
    online: false,
    button: 'Yêu cầu chấm lại',
    buttonTitle: 'Yêu cầu giáo viên chấm lại bài này',
    note: null,
    reviewer: 'giáo viên',
  };
}

export function regradeStatusText(request) {
  if (!request) return '';
  if (request.status === 'pending') {
    return '⏳ Đã gửi yêu cầu chấm lại — chờ giáo viên phản hồi.';
  }
  if (request.status === 'rejected') {
    return `Yêu cầu chấm lại bị từ chối: ${request.admin_response || '—'}`;
  }
  if (request.status === 'fulfilled') {
    return '✓ Bài đã được chấm lại theo yêu cầu của bạn.';
  }
  return '';
}

export function selectWritingResultView(resultState, requestKey) {
  if (resultState?.key === requestKey && resultState.value) return resultState.value;
  return { kind: 'loading' };
}

const LEXICAL_ORIGINAL_FIELDS = ['originalWord', 'original', 'word', 'from'];
const LEXICAL_UPGRADE_FIELDS = ['suggestedUpgrade', 'upgrade', 'suggestion', 'upgraded', 'to', 'improved'];

// A suggestion written wholly in one pair of brackets, such as "(remove entirely)",
// is an instruction to the learner, not a word to save. Partial brackets stay.
const INSTRUCTION_ONLY = /^\([^()]*\)\.?$/;
const isInstructionOnly = (value) => typeof value === 'string' && INSTRUCTION_ONLY.test(value.trim());

function lexicalWordArray(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value.wordsToUpgrade)) return value.wordsToUpgrade;
  if (Array.isArray(value.upgrades)) return value.upgrades;
  if (Array.isArray(value.suggestions)) return value.suggestions;
  return null;
}

/**
 * Extract up to `limit` (default 8) deduplicated upgrade vocabulary entries
 * round-robin from `lexicalAnalysis` for the Writing result save box.
 * @param {unknown} lexicalValue
 * @param {number} [limit=8]
 * @returns {Array<{ entry: import('./review-vocab-save.mjs').ParsedReviewVocabEntry, original: string }>}
 */
export function writingUpgradeSaveRows(lexicalValue, limit = 8) {
  const rawWords = lexicalWordArray(lexicalValue);
  if (!Array.isArray(rawWords) || rawWords.length === 0 || limit <= 0) return [];

  const items = [];
  for (const item of rawWords) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const origRaw = LEXICAL_ORIGINAL_FIELDS.map((k) => item[k]).find((v) => typeof v === 'string' && v.trim());
    const original = origRaw ? origRaw.trim() : '';
    let candidates = [];
    if (Array.isArray(item.suggestions) && item.suggestions.length > 0) {
      candidates = item.suggestions;
    } else {
      const single = LEXICAL_UPGRADE_FIELDS.map((k) => item[k]).find((v) => typeof v === 'string' && v.trim());
      if (single) candidates = [single];
    }
    // Drop them before the round-robin, so a real suggestion behind them keeps its turn.
    candidates = candidates.filter((candidate) => !isInstructionOnly(candidate));
    if (candidates.length > 0) items.push({ original, candidates });
  }

  if (items.length === 0) return [];
  const maxRounds = Math.max(...items.map((it) => it.candidates.length));
  const rows = [];
  const seen = new Set();

  for (let round = 0; round < maxRounds; round += 1) {
    for (const item of items) {
      if (rows.length >= limit) return rows;
      const rawCandidate = item.candidates[round];
      if (typeof rawCandidate !== 'string') continue;
      const entry = parseReviewVocabEntry(rawCandidate);
      if (!entry.headword) continue;
      const dedupKey = entry.headword.toLowerCase();
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      rows.push({ entry, original: item.original });
    }
  }
  return rows;
}
