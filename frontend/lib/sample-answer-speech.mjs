const SENTENCE_ABBREVIATIONS_RE = /\b(e\.g|i\.e|mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|a\.m|p\.m|u\.s|u\.k)\./gi;
const SENTENCE_END_DOT_SENTINEL = '\uE000';
const VIETNAMESE_CHAR_RE = /[ăâđêôơưĂÂĐÊÔƠƯẠ-ỹ]/;

/** Split a Speaking sample answer into non-empty spoken sentences without breaking common abbreviations. */
export function splitSampleSentences(rawText) {
  if (typeof rawText !== 'string') return [];
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  const out = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const masked = line.replace(
      SENTENCE_ABBREVIATIONS_RE,
      (_, prefix) => `${prefix}${SENTENCE_END_DOT_SENTINEL}`,
    );
    const parts = masked.split(/(?<=[.!?])\s+/);
    for (const part of parts) {
      const restored = part.replaceAll(SENTENCE_END_DOT_SENTINEL, '.').trim();
      if (restored) out.push(restored);
    }
  }
  return out;
}

/** Pick the best available English SpeechSynthesisVoice, preferring en-GB over other en-* voices. */
export function pickEnglishVoice(voices) {
  if (!Array.isArray(voices) || !voices.length) return null;
  const english = voices.filter(
    (voice) => voice && typeof voice.lang === 'string' && /^en(?:[-_]|$)/i.test(voice.lang.trim()),
  );
  if (!english.length) return null;
  const gbVoices = english.filter((voice) => /^en[-_]gb(?:$|[-_])/i.test(voice.lang.trim()));
  if (gbVoices.length) {
    return gbVoices.find((voice) => voice.default) || gbVoices[0];
  }
  return english.find((voice) => voice.default) || english[0];
}

/** Return true if text contains Vietnamese-specific letters or tone marks after NFC normalization. */
export function hasVietnameseText(rawText) {
  if (typeof rawText !== 'string' || !rawText) return false;
  return VIETNAMESE_CHAR_RE.test(rawText.normalize('NFC'));
}
