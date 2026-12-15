import TOPIC_MAP from './speaking-topic-vocab-map.json' with { type: 'json' };

const VALID_CODE_RE = /^T(?:0[1-9]|[12][0-9]|30)$/;
const MAP_INDEX_CACHE = new WeakMap();

export function normalizeSpeakingTopicKey(topic) {
  if (typeof topic !== 'string') return '';
  return topic
    .normalize('NFC')
    .replace(/[\u2018\u2019\u201B\u2032\u02BC]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,!?;:'"()[\]{}\-…]+|[\s.,!?;:'"()[\]{}\-…]+$/g, '')
    .replace(/\s+,/g, ',')
    .trim()
    .toLowerCase();
}

function relaxSpeakingTopicPunctuation(normalizedKey) {
  return normalizedKey
    .replace(/[-,.:;!?'"()[\]{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getNormalizedMapIndex(map) {
  let cached = MAP_INDEX_CACHE.get(map);
  if (cached) return cached;
  const exact = new Map();
  const relaxed = new Map();
  for (const [rawKey, entry] of Object.entries(map)) {
    const normalized = normalizeSpeakingTopicKey(rawKey);
    if (!normalized) continue;
    if (!exact.has(normalized)) {
      exact.set(normalized, entry);
    }
    const relaxedKey = relaxSpeakingTopicPunctuation(normalized);
    if (relaxedKey && !relaxed.has(relaxedKey)) {
      relaxed.set(relaxedKey, entry);
    }
  }
  cached = { exact, relaxed };
  MAP_INDEX_CACHE.set(map, cached);
  return cached;
}

export function resolveSpeakingTopicVocab(topic, map = TOPIC_MAP) {
  if (typeof topic !== 'string' || topic.includes('|||')) return null;
  const key = normalizeSpeakingTopicKey(topic);
  if (!key || !map || typeof map !== 'object') return null;
  let entry = Object.hasOwn(map, key) ? map[key] : undefined;
  if (entry === undefined) {
    const index = getNormalizedMapIndex(map);
    entry = index.exact.get(key) ?? index.relaxed.get(relaxSpeakingTopicPunctuation(key));
  }
  if (!entry) return null;
  const rawCode = typeof entry === 'string' ? entry : entry?.code;
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  if (!VALID_CODE_RE.test(code)) return null;
  const headwords = Array.isArray(entry?.headwords)
    ? entry.headwords.map((hw) => String(hw || '').trim()).filter(Boolean).slice(0, 6)
    : [];
  return { code, headwords };
}

export function shouldShowSpeakingVocabHints({ part, mode, isClassAssignment, topic, map = TOPIC_MAP }) {
  if (part !== 2 && part !== 3) return null;
  if (mode !== 'practice' || isClassAssignment) return null;
  return resolveSpeakingTopicVocab(topic, map);
}

export function buildSpeakingVocabHintsPath(resolved, limit = 6) {
  if (!resolved || !VALID_CODE_RE.test(String(resolved.code || ''))) return null;
  const n = Math.max(1, Math.min(6, Number(limit) || 6));
  const params = new URLSearchParams({ n: String(n) });
  if (Array.isArray(resolved.headwords) && resolved.headwords.length > 0) {
    params.set('headwords', resolved.headwords.join(','));
  }
  return `/api/advanced-vocab/hints/${encodeURIComponent(resolved.code)}?${params.toString()}`;
}
