import { safeMediaUrl } from './speaking-session-result-model.mjs';

export const WEAK_WORD_AUDIO_UNAVAILABLE_COPY =
  'Bản ghi không còn phát được (có thể đã xoá theo chính sách lưu trữ)';

const AZURE_TICKS_PER_SECOND = 1e7;
const MIN_WORD_WINDOW_SECONDS = 0.25;
const FALLBACK_WORD_WINDOW_SECONDS = 1.5;

const isRecord = (value) => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const finiteNonNegative = (value) => (
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
);

export function parsePronunciationPayload(payload) {
  if (isRecord(payload)) return payload;
  if (typeof payload !== 'string') return null;
  const trimmed = payload.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function resolvePronunciationSampleStartSeconds(
  response,
  parsedPayload = null,
  options = {},
) {
  if (!isRecord(response)) return null;
  const payload = parsedPayload ?? parsePronunciationPayload(response.pronunciation_payload);
  const sampleMeta = isRecord(payload?.sample_meta) ? payload.sample_meta : null;

  if (sampleMeta?.full_test_sample === true) {
    if (sampleMeta.assessed_scope === 'segment') {
      return finiteNonNegative(sampleMeta.audio_start_s);
    }
    if (sampleMeta.assessed_scope === 'full') {
      return 0;
    }
    return null;
  }

  const scope = response.pronunciation_sample_scope;
  if (scope === 'segment') {
    return finiteNonNegative(response.pronunciation_sample_start_s);
  }
  if (scope === 'full') {
    return 0;
  }
  if (scope == null) {
    // Legacy unflagged Part 2 recordings >= 25s were sliced to a middle segment
    // without storing pronunciation_sample_start_s, so 0 + Offset would mis-seek.
    const questionPart = options?.questionPart;
    const duration = Number(response.duration_seconds);
    if (questionPart === 2 && Number.isFinite(duration) && duration >= 25) {
      return null;
    }
    return 0;
  }
  return null;
}

export function resolveWeakWordWindow(response, weakWord, options = {}) {
  if (!isRecord(response) || !isRecord(weakWord)) return null;
  const payload = parsePronunciationPayload(response.pronunciation_payload);
  if (!payload) return null;

  const baseStartS = resolvePronunciationSampleStartSeconds(response, payload, options);
  if (baseStartS == null) return null;

  const wordIndex = weakWord.word_index;
  if (!Number.isInteger(wordIndex) || wordIndex < 0) return null;

  const rawWords = Array.isArray(payload.NBest) && Array.isArray(payload.NBest[0]?.Words)
    ? payload.NBest[0].Words
    : null;
  if (!rawWords || wordIndex >= rawWords.length) return null;

  const rawWord = rawWords[wordIndex];
  const offsetTicks = finiteNonNegative(rawWord?.Offset);
  if (offsetTicks == null) return null;

  const startSeconds = Number((baseStartS + offsetTicks / AZURE_TICKS_PER_SECOND).toFixed(4));
  const responseDuration = finiteNonNegative(response.duration_seconds);
  if (responseDuration !== null && responseDuration > 0 && startSeconds >= responseDuration) {
    return null;
  }
  const rawDuration = rawWord?.Duration;
  const durationSeconds = (
    typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0
  )
    ? Number((rawDuration / AZURE_TICKS_PER_SECOND).toFixed(4))
    : null;
  const windowSeconds = durationSeconds != null
    ? Math.max(durationSeconds, MIN_WORD_WINDOW_SECONDS)
    : FALLBACK_WORD_WINDOW_SECONDS;
  const stopSeconds = Number((startSeconds + windowSeconds).toFixed(4));

  return {
    startSeconds,
    durationSeconds,
    stopSeconds,
  };
}

export function resolveRefreshedQuestionAudioUrl(audioItems, questionId) {
  const targetId = String(questionId || '').trim();
  if (!targetId || !Array.isArray(audioItems)) return '';
  for (const item of audioItems) {
    if (!isRecord(item)) continue;
    if (String(item.question_id || '').trim() !== targetId) continue;
    const safe = safeMediaUrl(item.url);
    if (safe) return safe;
  }
  return '';
}

const BCP47_VOICE_TAG_RE = /^[a-z]{2,3}(?:-[a-z0-9]+)*$/i;

function normalizeVoiceTag(tag) {
  if (typeof tag !== 'string') return '';
  const cleaned = tag.trim().replace(/_/g, '-').toLowerCase();
  return BCP47_VOICE_TAG_RE.test(cleaned) ? cleaned : '';
}

export function pickLocalSpeechVoice(voices, locale) {
  if (!Array.isArray(voices) || !voices.length) return null;
  const hasExplicitLocale = typeof locale === 'string' && locale.trim() !== '';
  const requested = hasExplicitLocale ? normalizeVoiceTag(locale) : 'en';
  if (!requested) return null;
  const primary = requested.split('-')[0];
  if (primary !== 'en') return null;

  const englishLocal = voices.filter((voice) => {
    if (!voice || typeof voice !== 'object' || voice.localService !== true) return false;
    const tag = normalizeVoiceTag(voice.lang);
    return tag === 'en' || tag.startsWith('en-');
  });
  if (!englishLocal.length) return null;

  const pickPreferred = (candidates) => candidates.find((v) => v.default === true) || candidates[0];

  if (hasExplicitLocale && requested !== 'en') {
    const exactMatches = englishLocal.filter((voice) => {
      const tag = normalizeVoiceTag(voice.lang);
      return tag === requested || tag.startsWith(`${requested}-`);
    });
    if (exactMatches.length) return pickPreferred(exactMatches);
  }

  const gbMatches = englishLocal.filter((voice) => {
    const tag = normalizeVoiceTag(voice.lang);
    return tag === 'en-gb' || tag.startsWith('en-gb-');
  });
  if (gbMatches.length) return pickPreferred(gbMatches);

  const usMatches = englishLocal.filter((voice) => {
    const tag = normalizeVoiceTag(voice.lang);
    return tag === 'en-us' || tag.startsWith('en-us-');
  });
  if (usMatches.length) return pickPreferred(usMatches);

  return pickPreferred(englishLocal);
}
