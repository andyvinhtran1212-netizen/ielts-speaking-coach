import TOPIC_MAP from './speaking-topic-vocab-map.json' with { type: 'json' };

const VALID_CODE_RE = /^T(?:0[1-9]|[12][0-9]|30)$/;

export function normalizeSpeakingTopicKey(topic) {
  if (typeof topic !== 'string') return '';
  return topic.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function resolveSpeakingTopicVocab(topic, map = TOPIC_MAP) {
  if (typeof topic !== 'string' || topic.includes('|||')) return null;
  const key = normalizeSpeakingTopicKey(topic);
  if (!key || !map || !Object.hasOwn(map, key)) return null;
  const entry = map[key];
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
