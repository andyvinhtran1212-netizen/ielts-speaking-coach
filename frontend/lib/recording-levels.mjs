// @ts-check

/** Below this level counts as silence (shared with Speaking exam room and mic check). */
export const SILENCE_RMS = 0.02;
/** Silence must last this long before the live exam room flags it. */
export const SILENCE_MS = 3000;
/** Minimum total voiced frame duration (ms) for a 5s mic check to count as audible. */
export const MIC_CHECK_MIN_VOICED_MS = 500;
const DEFAULT_FRAME_MS = 50;

/**
 * Level 0..1 = RMS of time-domain bytes, |b - 128| / 128 (mirrors `_roomLevel` in practice.js).
 * Returns `null` when there is no valid analyser.
 * @param {{ fftSize?: number, frequencyBinCount?: number, getByteTimeDomainData?: (buf: Uint8Array) => void } | null | undefined} analyser
 * @param {Uint8Array | null} [buf]
 * @returns {number | null}
 */
export function analyserRmsLevel(analyser, buf) {
  if (!analyser || typeof analyser.getByteTimeDomainData !== 'function') return null;
  const buffer = buf || new Uint8Array(analyser.fftSize || analyser.frequencyBinCount || 256);
  if (!buffer.length) return null;
  analyser.getByteTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const v = (buffer[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buffer.length);
}

/**
 * Classify a mic-check recording by accumulated voiced frame duration.
 * Never concludes silence when no measured frames exist (`analyser === null` -> `'unmeasured'`).
 * @param {ReadonlyArray<number | null | { level?: number | null, rms?: number | null, durationMs?: number, dtMs?: number }>} frames
 * @param {{ threshold?: number, minVoicedMs?: number }} [options]
 * @returns {'silent' | 'audible' | 'unmeasured'}
 */
export function isSilentTake(frames, { threshold = SILENCE_RMS, minVoicedMs = MIC_CHECK_MIN_VOICED_MS } = {}) {
  if (!Array.isArray(frames) || frames.length === 0) return 'unmeasured';
  let measuredCount = 0;
  let voicedMs = 0;
  for (const frame of frames) {
    let level = null;
    let durationMs = DEFAULT_FRAME_MS;
    if (typeof frame === 'number') {
      level = frame;
    } else if (frame && typeof frame === 'object') {
      const candidate = frame.level !== undefined ? frame.level : frame.rms;
      if (typeof candidate === 'number') level = candidate;
      const dt = frame.durationMs !== undefined ? frame.durationMs : frame.dtMs;
      if (typeof dt === 'number' && Number.isFinite(dt) && dt > 0) durationMs = dt;
    }
    if (typeof level !== 'number' || !Number.isFinite(level)) continue;
    measuredCount += 1;
    if (level >= threshold) voicedMs += durationMs;
  }
  if (measuredCount === 0) return 'unmeasured';
  return voicedMs < minVoicedMs ? 'silent' : 'audible';
}
