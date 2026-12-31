// Pure view-model for the native `/result` route.
//
// The backend session row is the canonical source for finalized session bands.
// Per-response feedback is used for qualitative detail and only as a backwards-
// compatibility fallback for completed legacy rows whose aggregate columns were
// never backfilled.

import { formatVnDay } from './writing-assignment-deadline.mjs';

const BAND_KEYS = Object.freeze(['fc', 'lr', 'gra', 'p']);

const GRAMMAR_CATEGORY_LABELS = Object.freeze({
  tense: 'Thì động từ',
  article: 'Mạo từ',
  preposition: 'Giới từ',
  missing_subject: 'Thiếu chủ ngữ',
  subject_verb_agreement: 'Sự hòa hợp chủ - động',
  verb_form: 'Dạng động từ',
  copula: 'Động từ to be',
  vocabulary: 'Từ vựng',
  punctuation: 'Dấu câu',
  spelling: 'Chính tả',
  style: 'Văn phong',
  grammar: 'Ngữ pháp',
  other: 'Khác',
});

const GRAMMAR_KEYWORDS = Object.freeze([
  ['articles', 'mạo từ', ['article', ' a ', ' an ', ' the ', 'definite', 'indefinite', 'mạo từ']],
  ['present-perfect', 'thì hiện tại hoàn thành', ['present perfect', 'have been', 'has been', 'have + past participle', 'for and since', 'already', 'just', 'yet']],
  ['present-continuous', 'thì hiện tại tiếp diễn', ['present continuous', 'present progressive', 'is + v-ing', 'are + v-ing', 'am + v-ing']],
  ['present-simple', 'thì hiện tại đơn', ['present simple', 'simple present', 'third person', 's-form', 'frequency adverb']],
  ['past-simple', 'thì quá khứ đơn', ['past simple', 'simple past', 'past tense', 'irregular verb', 'regular verb', 'v2']],
  ['future-forms', 'thì tương lai', ['future', 'going to', "won't", 'will be']],
  ['gerund', 'danh động từ', ['gerund', 'v-ing form', '-ing form', 'enjoy', 'avoid', 'finish', 'after preposition']],
  ['infinitive', 'to-infinitive', ['to-infinitive', 'to infinitive', 'want to', 'hope to', 'plan to', 'decide to', 'need to']],
  ['bare-infinitive', 'bare infinitive', ['bare infinitive', 'modal verb', 'after modal', 'can swim', 'should study', 'must use']],
  ['gerund-vs-infinitive', 'gerund và infinitive', ['gerund or infinitive', 'gerund vs infinitive', 'stop doing', 'stop to', 'remember doing', 'remember to', 'try doing', 'try to']],
  ['adjectives', 'tính từ', ['adjective', 'describing noun', 'attributive', 'predicative']],
  ['adverbs', 'trạng từ', ['adverb', 'adverbs', 'manner adverb', 'frequency adverb', 'adverbial']],
  ['adjective-vs-adverb', 'tính từ và trạng từ', ['adjective or adverb', 'adjective vs adverb', 'adjective instead of adverb', 'good or well', 'linking verb', 'look good', 'feel bad', 'sounds great']],
  ['sentence-elements', 'thành phần câu', ['subject', 'subject-verb agreement', 'verb agreement', 'sentence element', 'subject and verb']],
  ['countable-vs-uncountable', 'danh từ đếm được', ['countable', 'uncountable', 'count noun', 'mass noun', 'much or many', 'little or few']],
  ['singular-vs-plural', 'số ít / số nhiều', ['singular', 'plural', 'singular verb', 'plural verb', 'verb agreement']],
  ['compound-sentence', 'câu ghép', ['compound sentence', 'coordinating conjunction', 'fanboys', 'run-on sentence']],
  ['complex-sentence', 'câu phức', ['complex sentence', 'subordinate', 'subordinating conjunction', 'relative clause', 'because', 'although', 'even though']],
]);

// Strictly unambiguous grammar concepts/error labels for single-item matching
// (no common English articles/auxiliaries/conjunctions like "the", "just", "try to").
const GRAMMAR_LINK_CONCEPTS = Object.freeze([
  ['articles', ['definite article', 'indefinite article', 'zero article', 'articles', 'article', 'mạo từ']],
  ['present-perfect', ['present perfect', 'hiện tại hoàn thành']],
  ['present-continuous', ['present continuous', 'present progressive', 'hiện tại tiếp diễn']],
  ['present-simple', ['present simple', 'simple present', 'third person singular', 'hiện tại đơn']],
  ['past-simple', ['past simple', 'simple past', 'past tense', 'quá khứ đơn']],
  ['future-forms', ['future forms', 'future tense', 'future simple', 'thì tương lai']],
  ['gerund-vs-infinitive', ['gerund or infinitive', 'gerund vs infinitive', 'gerund và infinitive', 'danh động từ và động từ nguyên mẫu']],
  ['gerund', ['gerunds', 'gerund', 'danh động từ']],
  ['bare-infinitive', ['bare infinitive', 'nguyên mẫu không to']],
  ['infinitive', ['to-infinitive', 'to infinitive', 'infinitive', 'động từ nguyên mẫu']],
  ['adjective-vs-adverb', ['adjective or adverb', 'adjective vs adverb', 'adjective instead of adverb', 'tính từ và trạng từ', 'tính từ hay trạng từ']],
  ['adjectives', ['adjectives', 'adjective', 'tính từ']],
  ['adverbs', ['adverbs', 'adverb', 'trạng từ']],
  ['sentence-elements', ['subject-verb agreement', 'verb agreement', 'sentence elements', 'sentence element', 'hòa hợp chủ', 'hoà hợp chủ', 'chia động từ']],
  ['countable-vs-uncountable', ['uncountable', 'countable', 'count noun', 'mass noun', 'danh từ đếm được', 'không đếm được']],
  ['singular-vs-plural', ['singular verb', 'plural verb', 'singular', 'plural', 'số ít', 'số nhiều']],
  ['compound-sentence', ['compound sentence', 'coordinating conjunction', 'run-on sentence', 'câu ghép']],
  ['complex-sentence', ['complex sentence', 'subordinate clause', 'subordinating conjunction', 'relative clause', 'câu phức', 'mệnh đề quan hệ']],
  ['preposition-errors', ['prepositions', 'preposition', 'giới từ']],
]);

const WORD_CHAR_RE = /[a-z0-9À-ỹđĐ]/;

function hasWholePhrase(hay, phrase) {
  const target = phrase.toLowerCase();
  let from = 0;
  while (from <= hay.length - target.length) {
    const idx = hay.indexOf(target, from);
    if (idx < 0) return false;
    const before = idx > 0 ? hay[idx - 1] : '';
    const after = idx + target.length < hay.length ? hay[idx + target.length] : '';
    if ((!before || !WORD_CHAR_RE.test(before)) && (!after || !WORD_CHAR_RE.test(after))) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}

const GRAMMAR_META_FALLBACK = Object.freeze({
  articles: ['foundations', 'Articles (a / an / the)', 'Dùng đúng mạo từ trong mọi ngữ cảnh'],
  'present-perfect': ['tenses', 'Present Perfect', 'Hiện tại hoàn thành — cấu trúc, cách dùng và phân biệt với past simple'],
  'present-continuous': ['tenses', 'Present Continuous', 'Thì hiện tại tiếp diễn — hành động đang xảy ra hoặc kế hoạch tương lai'],
  'present-simple': ['tenses', 'Present Simple', 'Thì hiện tại đơn — thói quen, sự thật và trạng thái thường trực'],
  'past-simple': ['tenses', 'Past Simple', 'Thì quá khứ đơn — sự kiện và hành động đã hoàn thành'],
  'future-forms': ['tenses', 'Future Forms', 'Các dạng tương lai — will, going to và present continuous'],
  gerund: ['verb-patterns', 'Gerund (V-ing)', 'Danh động từ — khi nào dùng V-ing thay vì to-infinitive'],
  infinitive: ['verb-patterns', 'To-Infinitive', 'Động từ nguyên thể có “to” — cấu trúc và cách dùng'],
  'bare-infinitive': ['verb-patterns', 'Bare Infinitive', 'Động từ nguyên thể không có “to” — sau modal verbs và let/make'],
  'gerund-vs-infinitive': ['verb-patterns', 'Gerund vs. Infinitive', 'Khi nào dùng V-ing, khi nào dùng to-V — và các động từ có nghĩa khác nhau'],
  adjectives: ['modifiers', 'Adjectives', 'Tính từ — vị trí, thứ tự và cách dùng trong tiếng Anh'],
  adverbs: ['modifiers', 'Adverbs', 'Trạng từ — các loại và vị trí đúng trong câu'],
  'adjective-vs-adverb': ['modifiers', 'Adjective vs. Adverb', 'Phân biệt tính từ và trạng từ — lỗi phổ biến nhất trong speaking'],
  'sentence-elements': ['foundations', 'Sentence Elements', 'Các thành phần câu cơ bản — subject, verb, object, complement'],
  'countable-vs-uncountable': ['foundations', 'Countable vs. Uncountable', 'Danh từ đếm được và không đếm được — dùng how much hay how many?'],
  'singular-vs-plural': ['foundations', 'Singular & Plural', 'Số ít và số nhiều — cách chia động từ cho đúng'],
  'compound-sentence': ['sentence-structures', 'Compound Sentence', 'Câu ghép — nối hai mệnh đề độc lập bằng coordinating conjunctions'],
  'complex-sentence': ['sentence-structures', 'Complex Sentence', 'Câu phức — mệnh đề chính và mệnh đề phụ thuộc'],
  'preposition-errors': ['error-clinic', 'Lỗi dùng giới từ — Preposition Errors', 'Cách chọn giới từ đúng trong ngữ cảnh nói và viết'],
});

export function parseFeedback(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function numeric(value) {
  if (value == null || value === '') return null;
  const out = Number(value);
  return Number.isFinite(out) ? out : null;
}

export function safeMediaUrl(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  try {
    const parsed = new URL(raw);
    return ['http:', 'https:', 'blob:'].includes(parsed.protocol) ? raw : '';
  } catch (_) {
    return '';
  }
}

export function roundHalf(value) {
  const out = numeric(value);
  return out == null ? null : Math.round(out * 2) / 2;
}

export function bandClass(value) {
  const band = numeric(value);
  if (band == null) return 'band-none';
  if (band >= 7) return 'band-high';
  if (band >= 6) return 'band-mid';
  if (band >= 5) return 'band-warn';
  return 'band-low';
}

function uniqueStrings(values, max = Infinity) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const text = String(value == null ? '' : value).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function aggregateResponseBands(responses) {
  const sums = { fc: 0, lr: 0, gra: 0, p: 0 };
  const counts = { fc: 0, lr: 0, gra: 0, p: 0 };
  for (const response of responses) {
    const feedback = parseFeedback(response?.feedback);
    if (!feedback) continue;
    for (const key of BAND_KEYS) {
      const value = key === 'p'
        ? numeric(response?.final_band_p) ?? numeric(feedback.band_p)
        : numeric(feedback[`band_${key}`]);
      if (value == null) continue;
      sums[key] += value;
      counts[key] += 1;
    }
  }
  return Object.fromEntries(BAND_KEYS.map((key) => [
    key,
    counts[key] ? roundHalf(sums[key] / counts[key]) : null,
  ]));
}

function aggregateLists(responses) {
  const strengths = [];
  const improvements = [];
  const weaknesses = [];
  let grammarCount = 0;
  let vocabCount = 0;
  let hasSample = false;
  for (const response of responses) {
    const feedback = parseFeedback(response?.feedback);
    if (!feedback) continue;
    strengths.push(...(Array.isArray(feedback.strengths) ? feedback.strengths : []));
    improvements.push(...(Array.isArray(feedback.improvements) ? feedback.improvements : []));
    const grammar = Array.isArray(feedback.grammar_issues) ? feedback.grammar_issues : [];
    const vocab = Array.isArray(feedback.vocabulary_issues) ? feedback.vocabulary_issues : [];
    weaknesses.push(...grammar, ...vocab);
    grammarCount += grammar.length;
    vocabCount += vocab.length;
    hasSample ||= Boolean(feedback.sample_answer);
  }
  let takeaway = '';
  if (grammarCount || vocabCount) {
    takeaway = grammarCount >= vocabCount
      ? 'Ưu tiên sửa các lỗi ngữ pháp được đánh dấu trong từng câu trả lời'
      : 'Ưu tiên mở rộng vốn từ và dùng từ vựng chính xác hơn';
    takeaway += hasSample
      ? ', rồi luyện nói lại theo câu trả lời mẫu để củng cố.'
      : ', rồi luyện nói lại để củng cố.';
  }
  return {
    strengths: uniqueStrings(strengths, 5),
    improvements: uniqueStrings(improvements, 5),
    weaknesses: uniqueStrings(weaknesses, 5),
    takeaway,
  };
}

// R3 "N việc cần sửa trước": the items that recur across the most answers.
// Source order doubles as the tie-break priority (corrections are the most
// concrete, free-text improvements the least).
const FIX_SOURCES = Object.freeze(['grammar_issues', 'vocabulary_issues', 'improvements']);

function fixKey(value) {
  return String(value == null ? '' : value)
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function fixText(value) {
  return String(value == null ? '' : value).normalize('NFC').trim().replace(/\s+/g, ' ');
}

export function topFixes(responses, max = 3) {
  const items = new Map();
  let position = 0;
  const note = (key, priority, text, detail, seenInResponse) => {
    const current = items.get(key);
    if (!current) {
      items.set(key, { text, detail, count: 1, priority, first: position });
      seenInResponse.add(key);
    } else {
      if (!seenInResponse.has(key)) {
        current.count += 1;
        seenInResponse.add(key);
      }
      if (priority < current.priority) current.priority = priority;
      if (!current.detail && detail) current.detail = detail;
    }
    position += 1;
  };
  for (const response of Array.isArray(responses) ? responses : []) {
    if (response?.grading_status === 'failed') continue;
    const feedback = parseFeedback(response?.feedback);
    if (!feedback || feedback._failed === true) continue;
    const seenInResponse = new Set();
    for (const correction of Array.isArray(feedback.corrections) ? feedback.corrections : []) {
      const original = fixText(correction?.original);
      const corrected = fixText(correction?.corrected);
      if (!original || !corrected) continue;
      note(
        `c\u0000${fixKey(original)}\u0000${fixKey(corrected)}`,
        0,
        `${original} → ${corrected}`,
        fixText(correction?.explanation),
        seenInResponse,
      );
    }
    FIX_SOURCES.forEach((source, index) => {
      for (const value of Array.isArray(feedback[source]) ? feedback[source] : []) {
        if (typeof value !== 'string') continue;
        const text = fixText(value);
        if (!text) continue;
        note(`s\u0000${fixKey(text)}`, index + 1, text, '', seenInResponse);
      }
    });
  }
  return [...items.values()]
    .sort((a, b) => (b.count - a.count) || (a.priority - b.priority) || (a.first - b.first))
    .slice(0, max)
    .map(({ text, detail, count }) => (detail ? { text, detail, count } : { text, count }));
}

const CONFIDENCE_RANK = Object.freeze({ low: 0, medium: 1, high: 2 });

// Wording mirrors practice.js `_nativeReliabilityView` so both surfaces say the same thing.
const RELIABILITY_NOTES = Object.freeze({
  low: 'Âm thanh ghi âm có chất lượng hạn chế — điểm số và nhận xét lần này chỉ mang tính tham khảo. '
    + 'Hãy thử ghi âm lại ở nơi yên tĩnh hơn hoặc nói to và rõ hơn để nhận được đánh giá chính xác hơn.',
  medium: 'Một số phần nhận xét có thể cần xem như gợi ý tham khảo — chất lượng âm thanh hoặc tốc độ nói '
    + 'có thể ảnh hưởng nhẹ đến độ chính xác của đánh giá.',
});

export function reliabilityNote(responses) {
  let lowest = null;
  for (const response of Array.isArray(responses) ? responses : []) {
    const level = String(response?.score_confidence || response?.assessment_confidence || '');
    if (!Object.hasOwn(CONFIDENCE_RANK, level)) continue;
    if (lowest == null || CONFIDENCE_RANK[level] < CONFIDENCE_RANK[lowest]) lowest = level;
  }
  return lowest && RELIABILITY_NOTES[lowest]
    ? { level: lowest, message: RELIABILITY_NOTES[lowest] }
    : null;
}

export function transcriptSegments(transcript, grammarCheck) {
  const raw = String(transcript == null ? '' : transcript);
  const errors = Array.isArray(grammarCheck?.errors) ? grammarCheck.errors : [];
  const spans = errors
    .filter((error) => Number.isInteger(error?.transcript_offset_start)
      && Number.isInteger(error?.transcript_offset_end)
      && error.transcript_offset_start >= 0
      && error.transcript_offset_end > error.transcript_offset_start
      && error.transcript_offset_end <= raw.length)
    .slice()
    .sort((a, b) => a.transcript_offset_start - b.transcript_offset_start);
  const out = [];
  let cursor = 0;
  for (const error of spans) {
    const start = error.transcript_offset_start;
    const end = error.transcript_offset_end;
    if (start < cursor) continue;
    if (start > cursor) out.push({ kind: 'text', text: raw.slice(cursor, start) });
    out.push({
      kind: 'error',
      text: raw.slice(start, end),
      id: `${start}-${end}`,
      suggestion: String(error.suggestion || ''),
      explanation: String(error.explanation_vn || ''),
    });
    cursor = end;
  }
  if (cursor < raw.length) out.push({ kind: 'text', text: raw.slice(cursor) });
  return out.length ? out : [{ kind: 'text', text: raw }];
}

function grammarGroups(grammarCheck) {
  const errors = Array.isArray(grammarCheck?.errors) ? grammarCheck.errors : [];
  const groups = [];
  const byCategory = new Map();
  for (const error of errors) {
    const category = String(error?.category || 'other');
    if (!byCategory.has(category)) {
      const group = {
        category,
        label: GRAMMAR_CATEGORY_LABELS[category] || category,
        errors: [],
      };
      byCategory.set(category, group);
      groups.push(group);
    }
    byCategory.get(category).errors.push({
      id: `${error?.transcript_offset_start ?? ''}-${error?.transcript_offset_end ?? ''}`,
      original: String(error?.original_text || ''),
      suggestion: String(error?.suggestion || '(?)'),
      explanation: String(error?.explanation_vn || ''),
    });
  }
  const total = numeric(grammarCheck?.total_count);
  const displayed = numeric(grammarCheck?.displayed_count);
  return {
    groups,
    moreCount: total != null && displayed != null && total > displayed ? total - displayed : 0,
  };
}

// Keep warning & status copy in sync with backend/services/pdf_generator.py
// (_build_question_warnings / _question_status_message; no cross-file regex test per TESTPOLICY-0057).
function warnings(feedback) {
  const out = [];
  if (feedback?.off_topic_verdict?.is_on_topic === false) {
    const reason = String(feedback.off_topic_verdict.reasoning || '').trim();
    out.push({
      icon: '⚠️',
      message: 'Cảnh báo: Câu trả lời có thể chưa bám sát đề, nên band cho câu này đã bị giới hạn (không phản ánh năng lực thật của bạn).'
        + (reason ? ` Lý do: ${reason}` : ''),
    });
  }
  if (feedback?.length_warning === true) {
    const duration = numeric(feedback.audio_duration_seconds);
    const threshold = numeric(feedback.length_soft_threshold);
    out.push({
      icon: '⏱️',
      message: `Cảnh báo: Câu trả lời chỉ ${duration == null ? '?' : duration.toFixed(1)}s, ngắn hơn ngưỡng tham khảo ${threshold == null ? '?' : Math.round(threshold)}s. Có thể giới hạn band tối đa.`,
    });
  }
  return out;
}

function responseBandPills(response, feedback, isPractice, isContentPurged = false, gradingFailed = false) {
  let pills = [];
  if (feedback) {
    if (isPractice) {
      const band = numeric(response?.final_overall_band) ?? numeric(feedback.overall_band);
      if (band != null) pills = [{ key: 'overall', label: 'Band', value: roundHalf(band) }];
    } else {
      pills = BAND_KEYS.flatMap((key) => {
        const value = key === 'p'
          ? numeric(response?.final_band_p) ?? numeric(feedback.band_p)
          : numeric(feedback[`band_${key}`]);
        return value == null ? [] : [{ key, label: key.toUpperCase(), value: roundHalf(value) }];
      });
    }
  }
  if (
    pills.length === 0
    && !gradingFailed
    && (Boolean(feedback) || isContentPurged)
    && response?.grading_status === 'completed'
    && feedback?._failed !== true
  ) {
    const retainedOverall = numeric(response?.final_overall_band) ?? numeric(response?.overall_band);
    if (retainedOverall != null) {
      return [{ key: 'overall', label: 'Band', value: roundHalf(retainedOverall) }];
    }
  }
  return pills;
}

function speechRateCopy(response, isContentPurged = false) {
  if (!response || isContentPurged) return null;
  const wpm = numeric(response.words_per_minute);
  const duration = numeric(response.duration_seconds);
  if (wpm == null || wpm <= 0 || duration == null || duration < 3) return null;
  const roundedWpm = Math.round(wpm);
  const roundedSeconds = Math.round(duration);
  if (roundedWpm <= 0 || roundedSeconds <= 0) return null;
  return `Tốc độ nói: ${roundedWpm} từ/phút (cả câu trả lời, ${roundedSeconds} giây)`;
}

function responseCards(questions, responses, audioUrlMap, isContentPurged = false) {
  const byQuestion = new Map(responses.map((response) => [String(response?.question_id || ''), response]));
  return questions.map((question, index) => {
    const response = byQuestion.get(String(question?.id || '')) || null;
    const feedback = parseFeedback(response?.feedback);
    const purgedScored = isScoredGradedResponse(response, isContentPurged) && !feedback;
    const gradingFailed = Boolean(response) && !purgedScored && (
      response?.grading_status === 'failed' || !feedback || feedback?._failed === true
    );
    const isPractice = Boolean(feedback && Array.isArray(feedback.grammar_issues));
    let statusMessage = '';
    if (gradingFailed) {
      statusMessage = response?.grading_status === 'failed'
        ? 'Hệ thống chấm điểm gặp lỗi với câu trả lời này.'
        : response?.stt_status === 'failed'
          ? 'Không nhận dạng được giọng nói (STT thất bại).'
          : 'Chấm điểm chưa hoàn thành. Vui lòng thử lại sau.';
    } else if (purgedScored) {
      statusMessage = 'Nội dung câu trả lời và nhận xét chi tiết đã được xoá theo chính sách lưu trữ; điểm số vẫn được giữ lại.';
    }
    const grammar = grammarGroups(feedback?.grammar_check);
    return {
      key: String(question?.id || index),
      questionId: String(question?.id || ''),
      questionText: String(question?.question_text || ''),
      cueBullets: Array.isArray(question?.cue_card_bullets)
        ? uniqueStrings(question.cue_card_bullets) : [],
      cueReflection: String(question?.cue_card_reflection || ''),
      response,
      feedback,
      gradingFailed,
      contentPurged: purgedScored,
      statusMessage,
      isPractice,
      bandPills: responseBandPills(response, feedback, isPractice, isContentPurged, gradingFailed),
      speechRateText: speechRateCopy(response, isContentPurged),
      warnings: warnings(feedback),
      transcript: response?.transcript
        ? transcriptSegments(response.transcript, feedback?.grammar_check)
        : [],
      grammarGroups: grammar.groups,
      grammarMoreCount: grammar.moreCount,
      audioUrl: safeMediaUrl(
        audioUrlMap[String(question?.id || '')] || response?.audio_url || '',
      ),
      audioLookupFailed: response?.audio_lookup_failed === true
        && !safeMediaUrl(audioUrlMap[String(question?.id || '')] || response?.audio_url || ''),
      audioFilename: `recording-q${index + 1}.webm`,
    };
  });
}

function articleIndex(categoriesPayload) {
  const out = new Map();
  const categories = Array.isArray(categoriesPayload)
    ? categoriesPayload
    : Array.isArray(categoriesPayload?.categories)
      ? categoriesPayload.categories
      : [];
  for (const category of categories) {
    for (const article of Array.isArray(category?.articles) ? category.articles : []) {
      if (!article?.slug) continue;
      out.set(String(article.slug), {
        category: String(article.category || category?.slug || ''),
        title: String(article.title || article.slug),
        summary: String(article.summary || ''),
      });
    }
  }
  return out;
}

function fallbackMeta(slug) {
  const item = GRAMMAR_META_FALLBACK[slug];
  return item ? { category: item[0], title: item[1], summary: item[2] } : null;
}

function grammarFallbackTexts(responses) {
  const buckets = { gi: [], co: [], im: [], gf: [] };
  for (const response of responses) {
    const feedback = parseFeedback(response?.feedback);
    if (!feedback) continue;
    buckets.gi.push(...(Array.isArray(feedback.grammar_issues) ? feedback.grammar_issues : []));
    for (const correction of Array.isArray(feedback.corrections) ? feedback.corrections : []) {
      buckets.co.push(correction?.explanation, correction?.original, correction?.corrected);
    }
    buckets.im.push(...(Array.isArray(feedback.improvements) ? feedback.improvements : []));
    buckets.im.push(feedback.improved_response);
    buckets.gf.push(feedback.gra_feedback);
  }
  return Object.fromEntries(Object.entries(buckets).map(([key, values]) => [
    key,
    values.filter(Boolean).join(' ').toLowerCase(),
  ]));
}

function grammarReason(field, topic) {
  const suffix = topic ? ` về ${topic}` : '';
  if (field === 'gi') return `Gợi ý vì bài có lỗi ngữ pháp${suffix}`;
  if (field === 'co') return `Gợi ý vì có correction liên quan${suffix}`;
  if (field === 'im') return `Gợi ý để cải thiện${suffix}`;
  return `Gợi ý dựa trên grammar feedback${suffix}`;
}

export function grammarResources(responses, categoriesPayload) {
  const index = articleIndex(categoriesPayload);
  const seen = new Set();
  const canonical = [];
  let sawCanonical = false;
  for (const response of responses) {
    const feedback = parseFeedback(response?.feedback);
    const recommendations = Array.isArray(feedback?.grammar_recommendations)
      ? feedback.grammar_recommendations
      : [];
    sawCanonical ||= recommendations.length > 0;
    for (const rec of recommendations) {
      const slug = String(rec?.slug || '');
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const meta = index.get(slug) || fallbackMeta(slug) || {
        category: String(rec?.category || ''),
        title: String(rec?.title || slug),
        summary: '',
      };
      if (!meta.category) continue;
      canonical.push({
        slug,
        ...meta,
        anchor: String(rec?.anchor || ''),
        recId: String(rec?.rec_id || ''),
        reason: grammarReason('gi', String(rec?.issue || '')),
        source: 'canonical',
      });
      if (canonical.length === 3) return canonical;
    }
  }
  // Backend recommendations are the canonical source. If they exist but are
  // malformed/stale, empty is safer than replacing them with a client guess.
  if (canonical.length || sawCanonical) return canonical;

  const texts = grammarFallbackTexts(responses);
  const scored = [];
  for (const [slug, topic, keywords] of GRAMMAR_KEYWORDS) {
    const scores = { gi: 0, co: 0, im: 0, gf: 0 };
    for (const keyword of keywords) {
      const term = keyword.toLowerCase();
      if (texts.gi.includes(term)) scores.gi += 4;
      if (texts.co.includes(term)) scores.co += 3;
      if (texts.im.includes(term)) scores.im += 2;
      if (texts.gf.includes(term)) scores.gf += 1;
    }
    const score = scores.gi + scores.co + scores.im + scores.gf;
    const meta = index.get(slug) || fallbackMeta(slug);
    if (!score || !meta) continue;
    const field = Object.entries(scores).reduce((best, current) => (
      current[1] > best[1] ? current : best
    ), ['gi', scores.gi])[0];
    scored.push({
      slug,
      ...meta,
      anchor: '',
      recId: '',
      reason: grammarReason(field, topic),
      source: 'fallback',
      score,
    });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 3);
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// Match only Python float() edge whitespace (includes \u0085 NEL, excludes \uFEFF BOM stripped by JS trim()).
const PY_FLOAT_EDGE_WS_RE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

function classifyBandValue(value) {
  if (value == null) return 'missing';
  if (typeof value === 'number') return Number.isFinite(value) ? 'valid' : 'uncertain';
  if (typeof value === 'string') {
    const stripped = value.replace(PY_FLOAT_EDGE_WS_RE, '');
    if (stripped === '') return 'missing';
    return STRICT_DECIMAL_RE.test(stripped) && Number.isFinite(Number(stripped)) ? 'valid' : 'uncertain';
  }
  return 'uncertain';
}

function isScoredGradedResponse(response, isContentPurged = false) {
  if (!response || response?.grading_status !== 'completed') return false;
  const feedback = parseFeedback(response?.feedback);
  if (isContentPurged) {
    if (feedback?._failed === true) return false;
  } else if (!feedback || feedback?._failed === true) {
    return false;
  }
  return numeric(response?.overall_band) != null || numeric(response?.final_overall_band) != null;
}

function parsePyFeedbackForAggregate(raw) {
  if (raw == null || raw === '') return { fb: null, uncertain: false, emptyJsonString: false };
  if (typeof raw === 'object') {
    if (Array.isArray(raw)) return { fb: null, uncertain: false, emptyJsonString: false };
    return { fb: Object.keys(raw).length > 0 ? raw : null, uncertain: false, emptyJsonString: false };
  }
  if (typeof raw !== 'string') return { fb: null, uncertain: false, emptyJsonString: false };
  if (raw.trim() === '') return { fb: null, uncertain: false, emptyJsonString: false };
  try {
    const parsed = JSON.parse(raw);
    const dict = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    // Python `if not raw: continue` treats non-empty string "{}" as truthy (sessions.py)
    // whereas `_expected_session_bands` skips empty `{}` after parsing (pronunciation.py).
    if (dict && Object.keys(dict).length === 0) return { fb: null, uncertain: false, emptyJsonString: true };
    return { fb: dict, uncertain: false, emptyJsonString: false };
  } catch (_) {
    return { fb: null, uncertain: true, emptyJsonString: false };
  }
}

function inspectResponseContribution(response) {
  let uncertain = false;

  const overallState = classifyBandValue(response?.final_overall_band ?? response?.overall_band);
  if (overallState === 'uncertain') uncertain = true;
  const hasRowOverall = overallState === 'valid';

  const { fb, uncertain: fbUncertain, emptyJsonString } = parsePyFeedbackForAggregate(response?.feedback);
  if (fbUncertain || (emptyJsonString && response?.final_band_p != null)) uncertain = true;

  let hasCrit = false;
  if (fb) {
    for (const key of ['fc', 'lr', 'gra']) {
      const state = classifyBandValue(fb[`band_${key}`]);
      if (state === 'uncertain') uncertain = true;
      if (state === 'valid') hasCrit = true;
    }
    const pRaw = response?.final_band_p != null ? response.final_band_p : fb.band_p;
    const pState = classifyBandValue(pRaw);
    if (pState === 'uncertain') uncertain = true;
    if (pState === 'valid') hasCrit = true;
  }

  return { hasCrit, hasRowOverall, uncertain };
}

function isFollowupQuestion(question) {
  return String(question?.question_type || '') === 'followup';
}

function partialGradingSummary(questions, responses, { isSealed, isCompleted, overall, isContentPurged = false }) {
  if (isSealed || !Array.isArray(questions) || questions.length === 0) return null;
  const followupIds = new Set(
    questions
      .filter(isFollowupQuestion)
      .map((question) => String(question?.id || ''))
      .filter(Boolean),
  );
  const coreQuestions = questions.filter((question) => !isFollowupQuestion(question));
  if (coreQuestions.length === 0) return null;
  const coreResponses = responses.filter((response) => !followupIds.has(String(response?.question_id || '')));
  const byQuestion = new Map(coreResponses.map((response) => [String(response?.question_id || ''), response]));
  const countedRows = [];
  for (const question of coreQuestions) {
    const response = byQuestion.get(String(question?.id || '')) || null;
    if (isScoredGradedResponse(response, isContentPurged)) countedRows.push(response);
  }
  const graded = countedRows.length;
  const total = coreQuestions.length;
  if (graded <= 0 || graded >= total) return null;

  if (isContentPurged) {
    return {
      graded,
      total,
      notice: `Phiên này mới chấm ${graded}/${total} câu.`,
    };
  }

  const inspected = coreResponses.map((response) => ({
    response,
    ...inspectResponseContribution(response),
  }));
  const anyUncertain = inspected.some((item) => item.uncertain);
  const contributors = inspected.some((item) => item.hasCrit)
    ? inspected.filter((item) => item.hasCrit).map((item) => item.response)
    : inspected.filter((item) => item.hasRowOverall).map((item) => item.response);
  const countedSet = new Set(countedRows);
  const matchesContributors = !anyUncertain
    && contributors.length === countedRows.length
    && contributors.every((row) => countedSet.has(row));

  return {
    graded,
    total,
    notice: isCompleted && overall != null && matchesContributors
      ? `Phiên này mới chấm ${graded}/${total} câu — điểm đang tính trên ${graded}/${total} câu.`
      : `Phiên này mới chấm ${graded}/${total} câu.`,
  };
}

/**
 * Resolve one Grammar Wiki link for a plain-text grammar issue or teacher
 * advice item without inventing unverified slugs (K-D52-S088).
 * @param {string | Record<string, unknown>} input
 * @param {unknown} [categoriesPayload]
 */
export function matchGrammarWikiLink(input, categoriesPayload = null) {
  const index = articleIndex(categoriesPayload);
  const spec = input && typeof input === 'object' ? input : { text: input };
  const explicitSlug = String(spec.slug || spec.grammar_slug || '').trim();
  const explicitCategory = String(spec.category || spec.grammar_category || '').trim();
  const anchor = String(spec.anchor || '').trim();
  if (explicitSlug || explicitCategory) {
    if (!/^[a-z0-9-]+$/.test(explicitSlug) || !/^[a-z0-9-]+$/.test(explicitCategory)) return null;
    const meta = index.get(explicitSlug) || fallbackMeta(explicitSlug);
    if (!meta || meta.category !== explicitCategory) return null;
    return {
      slug: explicitSlug,
      category: meta.category,
      title: meta.title,
      href: `/grammar/${encodeURIComponent(meta.category)}/${encodeURIComponent(explicitSlug)}`
        + (anchor ? `#${encodeURIComponent(anchor)}` : ''),
    };
  }

  const raw = String(spec.text || '').trim().toLowerCase();
  if (!raw) return null;
  let bestScore = 0;
  let bestMatches = [];
  for (const [slug, phrases] of GRAMMAR_LINK_CONCEPTS) {
    let maxLen = 0;
    let hits = 0;
    for (const phrase of phrases) {
      if (!hasWholePhrase(raw, phrase)) continue;
      hits += 1;
      if (phrase.length > maxLen) maxLen = phrase.length;
    }
    if (!hits) continue;
    const meta = index.get(slug) || fallbackMeta(slug);
    if (!meta) continue;
    const score = maxLen * 100 + hits;
    if (score > bestScore) {
      bestScore = score;
      bestMatches = [{ slug, meta }];
    } else if (score === bestScore) {
      bestMatches.push({ slug, meta });
    }
  }
  if (bestMatches.length !== 1) return null;
  const winner = bestMatches[0];
  return {
    slug: winner.slug,
    category: winner.meta.category,
    title: winner.meta.title,
    href: `/grammar/${encodeURIComponent(winner.meta.category)}/${encodeURIComponent(winner.slug)}`,
  };
}

const CRITERIA_SHORT_LABELS = Object.freeze([
  ['fc', 'FC'],
  ['lr', 'LR'],
  ['gra', 'GRA'],
  ['p', 'P'],
]);

function compareBandPair(prevRaw, currRaw) {
  const prev = roundHalf(prevRaw);
  const curr = roundHalf(currRaw);
  if (prev == null || curr == null) return null;
  const direction = curr > prev ? 'up' : curr < prev ? 'down' : 'same';
  const arrow = direction === 'up' ? '▲' : direction === 'down' ? '▼' : '=';
  return {
    prev,
    curr,
    prevText: prev.toFixed(1),
    currText: curr.toFixed(1),
    direction,
    arrow,
  };
}

export function buildPreviousSameTopicComparison(session, currentBands, currentOverall) {
  const prev = session?.previous_same_topic;
  if (!prev || typeof prev !== 'object') return null;
  if (session?.status !== 'completed') return null;
  if (session?.mode === 'test_full' || session?.sitting_id != null || session?.full_test_attempt_id != null) {
    return null;
  }
  const prevSessionId = String(prev.session_id || '').trim();
  if (!prevSessionId) return null;
  const overall = compareBandPair(prev.overall_band, currentOverall);
  if (!overall) return null;

  const criteria = CRITERIA_SHORT_LABELS
    .map(([key, label]) => {
      const comparison = compareBandPair(prev[`band_${key}`], currentBands?.[key]);
      return comparison ? { key, label, ...comparison } : null;
    })
    .filter(Boolean);

  return {
    sessionId: prevSessionId,
    href: `/result?session_id=${encodeURIComponent(prevSessionId)}`,
    dateLabel: formatVnDay(prev.completed_at || prev.started_at),
    overall,
    criteria,
  };
}

const FINISH_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Every question has its answer on the server, only the session is still open: the completion may be on its way.
 * Past `resume_expires_at` the server refuses to complete the session, so there is nothing left to wait for.
 */
export function awaitsCompletion(session, now = Date.now()) {
  if (Date.parse(session?.resume_expires_at || '') <= now) return false;
  const questions = Array.isArray(session?.questions) ? session.questions : [];
  const answered = new Set((Array.isArray(session?.responses) ? session.responses : [])
    .map((response) => String(response?.question_id ?? '')));
  return session?.status !== 'completed' && session?.results_sealed !== true
    && questions.length > 0 && questions.every((question) => answered.has(String(question?.id ?? question?.question_id)));
}

/** Where the learner can close such a session: the practice page does it on opening, for 24 hours after the start. */
export function finishSessionHref(session, now = Date.now()) {
  const started = Date.parse(session?.started_at || session?.created_at || '');
  const id = String(session?.id || session?.session_id || '');
  if (!id || session?.mode !== 'test_part' || !awaitsCompletion(session, now)) return '';
  if (!(now - started < FINISH_WINDOW_MS)) return '';
  return `/practice/session?session_id=${encodeURIComponent(id)}`;
}

export function buildSessionResult(session, categoriesPayload = null, audioItems = []) {
  const responses = Array.isArray(session?.responses) ? session.responses : [];
  const questions = Array.isArray(session?.questions) ? session.questions : [];
  const isCompleted = session?.status === 'completed';
  const isPractice = responses.some((response) => (
    Array.isArray(parseFeedback(response?.feedback)?.grammar_issues)
  ));
  const canonicalBands = Object.fromEntries(BAND_KEYS.map((key) => [
    key,
    numeric(session?.[`band_${key}`]),
  ]));
  const hasAnyCanonicalBand = BAND_KEYS.some((key) => canonicalBands[key] != null);
  const legacyFallbackComplete = responses.length > 0 && responses.every((response) => {
    const feedback = parseFeedback(response?.feedback);
    return response?.grading_status === 'completed'
      && Boolean(feedback)
      && feedback?._failed !== true;
  });
  const legacyBands = isCompleted && !hasAnyCanonicalBand && legacyFallbackComplete
    ? aggregateResponseBands(responses)
    : {};
  const bands = Object.fromEntries(BAND_KEYS.map((key) => [
    key,
    canonicalBands[key] ?? legacyBands[key] ?? null,
  ]));
  const overall = numeric(session?.overall_band);
  const lists = aggregateLists(responses);
  const audioUrlMap = Object.fromEntries((Array.isArray(audioItems) ? audioItems : [])
    .filter((item) => item?.question_id && item?.url)
    .map((item) => [String(item.question_id), String(item.url)]));

  const explicitSeal = typeof session?.results_sealed === 'boolean'
    ? session.results_sealed
    : null;
  const legacyReceiptSeal = Boolean(session?.sitting_id && responses.length === 0
    && Array.isArray(session?.response_receipts) && session.response_receipts.length > 0);
  const isSealed = explicitSeal ?? legacyReceiptSeal;
  const classTaskItemId = String(session?.class_task?.item_id || session?.class_assignment_item_id || '');
  const isClassTask = Boolean(classTaskItemId);

  const isContentPurged = Boolean(session?.content_purged_at);

  return {
    sessionId: String(session?.id || session?.session_id || ''),
    part: session?.part == null ? '?' : String(session.part),
    topic: String(session?.topic || ''),
    mode: String(session?.mode || 'practice'),
    status: String(session?.status || ''),
    startedAt: session?.started_at || session?.created_at || null,
    completedAt: session?.completed_at || null,
    isCompleted,
    finishHref: finishSessionHref(session),
    isPractice,
    isSealed,
    isMockSitting: Boolean(session?.sitting_id),
    isClassTask,
    classTaskItemId,
    returnHref: isClassTask ? '/course/assigned' : '/speaking',
    returnLabel: isClassTask ? 'Về lớp học' : 'Quay lại',
    contextLabel: isClassTask ? 'Bài tập theo buổi' : 'Speaking',
    overall,
    bands,
    strengths: lists.strengths,
    improvements: isPractice ? lists.weaknesses : lists.improvements,
    takeaway: isCompleted && isPractice ? lists.takeaway : '',
    cards: isSealed ? [] : responseCards(questions, responses, audioUrlMap, isContentPurged),
    grammarResources: grammarResources(responses, categoriesPayload),
    topFixes: isCompleted && !isSealed ? topFixes(responses) : [],
    partialGrading: partialGradingSummary(questions, responses, {
      isSealed,
      isCompleted,
      overall,
      isContentPurged,
    }),
    reliabilityNote: isSealed ? null : reliabilityNote(responses),
    previousSameTopic: isSealed ? null : buildPreviousSameTopicComparison(session, bands, overall),
  };
}

/** Build a `category/slug -> bankId` lookup from `GET /api/grammar/exercises`, keeping the first valid bank per key. */
export function grammarPracticeIndex(payload) {
  const map = new Map();
  const banks = Array.isArray(payload?.banks) ? payload.banks : [];
  for (const bank of banks) {
    if (!bank || typeof bank !== 'object') continue;
    const id = String(bank.id ?? '').trim();
    const category = String(bank.category ?? '').trim();
    const slug = String(bank.slug ?? '').trim();
    if (!id || !category || !slug) continue;
    const key = `${category}/${slug}`;
    if (!map.has(key)) map.set(key, id);
  }
  return map;
}
