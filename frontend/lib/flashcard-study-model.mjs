const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function flashcardReturnHref(rawStack) {
  const stack = parseFlashcardStack(rawStack);
  if (stack?.mode === 'exam') return '/vocabulary/exam';
  if (stack?.mode === 'wiki') return `/vocabulary?cat=${encodeURIComponent(stack.key)}`;
  return '/vocabulary/flashcards';
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function optionalText(value) {
  return value == null ? '' : text(value);
}

function finite(value, { min = -Infinity, max = Infinity } = {}) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : null;
}

function textList(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  const normalized = value.map(text);
  return normalized.some((item) => !item) ? null : normalized;
}

function normalizeReview(value) {
  if (value == null) return null;
  const row = object(value);
  if (!row) return undefined;
  const intervalDays = finite(row.interval_days, { min: 0 });
  const easeFactor = finite(row.ease_factor, { min: 1.3, max: 3 });
  const reviewCount = finite(row.review_count, { min: 0 });
  const lapseCount = finite(row.lapse_count, { min: 0 });
  const nextReviewAt = text(row.next_review_at);
  if (intervalDays == null || !Number.isInteger(intervalDays)
    || easeFactor == null || reviewCount == null || !Number.isInteger(reviewCount)
    || lapseCount == null || !Number.isInteger(lapseCount) || !nextReviewAt) return undefined;
  return {
    intervalDays,
    easeFactor,
    reviewCount,
    lapseCount,
    lastReviewedAt: optionalText(row.last_reviewed_at),
    nextReviewAt,
  };
}

function normalizePersonalCard(value) {
  const row = object(value);
  const id = text(row?.id);
  const headword = text(row?.headword);
  const review = normalizeReview(row?.review);
  if (!UUID_RE.test(id) || !headword || review === undefined) return null;
  return {
    id,
    headword,
    definitionVi: optionalText(row.definition_vi),
    definitionEn: optionalText(row.definition_en),
    ipa: optionalText(row.ipa),
    example: optionalText(row.example_sentence),
    context: optionalText(row.context_sentence),
    topic: optionalText(row.topic),
    sourceType: optionalText(row.source_type),
    audioHeadword: optionalText(row.audio_headword),
    review,
  };
}

function normalizePublicCard(value) {
  const row = object(value);
  const slug = text(row?.slug);
  const headword = text(row?.headword);
  const collocations = textList(row?.collocations);
  const synonyms = textList(row?.synonyms);
  const antonyms = textList(row?.antonyms);
  if (!slug || !headword || collocations == null || synonyms == null || antonyms == null) return null;
  return {
    slug,
    headword,
    pronunciation: optionalText(row.pronunciation),
    definitionVi: optionalText(row.definition_vi) || optionalText(row.gloss_vi),
    definitionEn: optionalText(row.definition_en),
    example: optionalText(row.example),
    partOfSpeech: optionalText(row.part_of_speech),
    level: optionalText(row.level),
    audioHeadword: optionalText(row.audio_headword),
    audioExample: optionalText(row.audio_example),
    collocations,
    synonyms,
    antonyms,
    memoryHook: optionalText(row.memory_hook),
    commonError: optionalText(row.common_error),
  };
}

function normalizeCards(value, normalizeCard, max = 2000) {
  if (!Array.isArray(value) || value.length > max) return null;
  const cards = value.map(normalizeCard);
  if (cards.some((card) => !card)) return null;
  const keys = cards.map((card) => card.id || card.slug);
  if (new Set(keys).size !== keys.length) return null;
  return cards;
}

export function parseFlashcardStack(value) {
  const stack = text(value);
  if (!stack) return null;
  if (stack.startsWith('wiki:')) {
    const key = stack.slice(5).trim();
    return key ? { raw: stack, mode: 'wiki', key, storageKey: `vocabflash:wiki:${key}` } : null;
  }
  if (stack.startsWith('examlist:')) {
    const key = stack.slice(9).trim();
    return key ? { raw: stack, mode: 'exam', key, storageKey: `vocabflash:wiki:exam:${key}` } : null;
  }
  if (stack.startsWith('auto:') || UUID_RE.test(stack)) {
    return { raw: stack, mode: 'personal', key: stack, storageKey: '' };
  }
  return null;
}

export const DUE_BATCH_SIZE = 20;

export function dueRemainingCount(total, batchSize, againCount) {
  return Math.max(0, total - batchSize + againCount);
}

export function normalizePersonalStack(value, expectedStack) {
  const row = object(value);
  if (!row || text(row.stack_id) !== expectedStack || !Array.isArray(row.cards)) return null;
  const isDue = expectedStack === 'auto:due';
  const total = row.cards.length;
  const source = isDue ? row.cards.slice(0, DUE_BATCH_SIZE) : row.cards;
  const cards = normalizeCards(source, normalizePersonalCard, 1000);
  if (!cards) return null;
  return { title: 'Học flashcard', cards, ...(isDue ? { total } : {}) };
}

export function normalizePublicStack(value, stack) {
  const row = object(value);
  const cards = normalizeCards(row?.cards, normalizePublicCard);
  if (!row || !cards) return null;
  if (stack.mode === 'wiki' && text(row.category) !== stack.key) return null;
  if (stack.mode === 'exam' && text(row.list) !== stack.key) return null;
  const title = stack.mode === 'wiki' ? text(row.category) : text(row.title);
  return { title: title || stack.key, cards };
}

export function normalizeReviewReceipt(value, expectedVocabId) {
  const row = object(value);
  const intervalDays = finite(row?.interval_days, { min: 0 });
  const easeFactor = finite(row?.ease_factor, { min: 1.3, max: 3 });
  const reviewCount = finite(row?.review_count, { min: 1 });
  if (!row || text(row.vocab_id) !== expectedVocabId || row.status !== 'success'
    || typeof row.replayed !== 'boolean' || intervalDays == null || !Number.isInteger(intervalDays)
    || easeFactor == null || reviewCount == null || !Number.isInteger(reviewCount)
    || !text(row.next_review_at)) return null;
  return {
    replayed: row.replayed,
    intervalDays,
    easeFactor,
    reviewCount,
    nextReviewAt: text(row.next_review_at),
  };
}

const DAY_MS = 86_400_000;
const VN_OFFSET_MS = 7 * 3_600_000;
const ROLLOVER_HOUR_VN = 4;
const EASE_FLOOR = 1.3;
const EASE_CAP = 3.0;
const INTERVAL_CAP = 36500;

function vnStudyDayOrdinal(value) {
  if (value == null || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  const shifted = new Date(ms + VN_OFFSET_MS);
  let day = Math.floor(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) / DAY_MS);
  if (shifted.getUTCHours() < ROLLOVER_HOUR_VN) day -= 1;
  return day;
}

/**
 * Pure mirror of backend ``services/srs.py:update_srs`` (mục 459, D-521; mục 767, D-952).
 * Exported for parity testing against the shared JSON fixture.
 */
export function computeNextSrsState(review, rating, { now = new Date(), floor = 0 } = {}) {
  const ease = review?.easeFactor ?? 2.5;
  const interval = review?.intervalDays ?? 1;
  const reviewCount = review?.reviewCount ?? 0;
  const lapseCount = review?.lapseCount ?? 0;
  const nowDay = vnStudyDayOrdinal(now);
  const lastDay = vnStudyDayOrdinal(review?.lastReviewedAt);
  const useRealGap = lastDay != null && nowDay != null && reviewCount > 0 && interval >= 1 && rating !== 'again';

  let nextInterval;
  let nextEase;
  let nextLapse = lapseCount;

  if (rating === 'again') {
    nextInterval = 0;
    nextEase = Math.max(EASE_FLOOR, ease - 0.2);
    nextLapse = lapseCount + 1;
  } else if (!useRealGap) {
    if (rating === 'hard') {
      nextInterval = Math.max(1, Math.floor(interval * 1.2));
      nextEase = Math.max(EASE_FLOOR, ease - 0.15);
    } else if (rating === 'good') {
      nextInterval = Math.max(1, Math.floor(interval * ease));
      nextEase = ease;
    } else {
      nextInterval = Math.max(1, Math.floor(interval * ease * 1.3));
      nextEase = Math.min(EASE_CAP, ease + 0.15);
    }
  } else {
    const elapsed = Math.max(0, nowDay - lastDay);
    if (elapsed === 0) {
      nextInterval = interval;
      nextEase = rating === 'hard' ? Math.max(EASE_FLOOR, ease - 0.15) : ease;
    } else if (elapsed < interval) {
      if (rating === 'hard') {
        nextInterval = interval;
        nextEase = Math.max(EASE_FLOOR, ease - 0.15);
      } else if (rating === 'good') {
        nextInterval = Math.max(interval, Math.floor(elapsed * ease));
        nextEase = ease;
      } else {
        nextInterval = Math.max(interval, Math.floor(elapsed * ease * 1.3));
        nextEase = Math.min(EASE_CAP, ease + 0.15);
      }
    } else {
      const dueDay = vnStudyDayOrdinal(review?.nextReviewAt);
      const overdue = dueDay == null ? 0 : Math.max(0, nowDay - dueDay);
      const late = Math.max(0, Math.min(elapsed - interval, overdue));
      // Mục 767 (D-952): Good >= I + 1 and Easy >= Good + 1 so low-ease cards cannot stall.
      const goodInterval = Math.max(interval + 1, Math.floor((interval + Math.floor(late / 2)) * ease));
      if (rating === 'hard') {
        nextInterval = Math.max(1, Math.floor(interval * 1.2));
        nextEase = Math.max(EASE_FLOOR, ease - 0.15);
      } else if (rating === 'good') {
        nextInterval = goodInterval;
        nextEase = ease;
      } else {
        nextInterval = Math.max(goodInterval + 1, Math.floor((interval + late) * ease * 1.3));
        nextEase = Math.min(EASE_CAP, ease + 0.15);
      }
    }
  }

  if (floor > 0 && nextInterval < floor) nextInterval = floor;
  if (nextInterval > INTERVAL_CAP) nextInterval = INTERVAL_CAP;
  return {
    intervalDays: nextInterval,
    easeFactor: nextEase,
    lapseCount: nextLapse,
    reviewCount: reviewCount + 1,
  };
}

/**
 * Rebuild ``card.review`` from the server ``/review`` receipt (C2).
 * Derives ``lastReviewedAt = nextReviewAt - intervalDays`` and bumps
 * ``lapseCount`` on non-replayed ``again`` ratings; turns ``null`` into a full object.
 */
export function applyReviewReceipt(review, rating, receipt) {
  const nextMs = Date.parse(receipt.nextReviewAt);
  const lastReviewedAt = Number.isFinite(nextMs)
    ? new Date(nextMs - receipt.intervalDays * DAY_MS).toISOString()
    : '';
  const prevLapse = review?.lapseCount ?? 0;
  const lapseCount = receipt.replayed ? prevLapse : prevLapse + (rating === 'again' ? 1 : 0);
  return {
    intervalDays: receipt.intervalDays,
    easeFactor: receipt.easeFactor,
    reviewCount: receipt.reviewCount,
    lapseCount,
    lastReviewedAt,
    nextReviewAt: receipt.nextReviewAt,
  };
}

export function nextIntervalLabel(card, rating, now = new Date()) {
  const days = computeNextSrsState(card.review, rating, { now }).intervalDays;
  if (days === 0) return 'Hôm nay';
  return days < 30 ? `${days} ngày` : `${Math.round(days / 30)} tháng`;
}

const SPEAKING_SOURCE_TYPES = new Set(['used_well', 'needs_review', 'upgrade_suggested']);

/** Return source-modal title and explanatory note for a personal flashcard. */
export function flashcardSourceCopy(sourceType) {
  if (SPEAKING_SOURCE_TYPES.has(text(sourceType))) {
    return {
      title: 'Câu gốc của bạn',
      note: 'Đây là câu chép lại từ bài nói và có thể còn lỗi ngữ pháp.',
    };
  }
  return {
    title: 'Câu bạn đã lưu',
    note: 'Câu được lưu cùng từ này. Nếu câu đến từ bài nói của bạn, câu có thể còn lỗi ngữ pháp.',
  };
}
