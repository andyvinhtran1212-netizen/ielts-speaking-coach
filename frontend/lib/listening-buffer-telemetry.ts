// D-441 LIS-AUDIO-BUFFER-EVENT-1 (kho 80, step A): count how often Listening
// test audio has to wait for data, so step B (preload) can be decided on
// numbers. One best-effort event per attempt through the existing
// POST /api/analytics/events. It never throws, is never awaited by the test
// flow, and carries no user agent, answers or learner details.

export const LISTENING_BUFFER_EVENT = 'listening_audio_buffering';

export interface ListeningBufferStats {
  stalls: number;
  stallMs: number;
  /** When the current wait timer was set (performance.now()), or null. */
  waitStartedAt: number | null;
  /** The current wait lasted 1 s or more and was counted as a stall. */
  waitCounted: boolean;
  bufferedPctAtStart: number | null;
  startCaptured: boolean;
  sentFor: string | null;
}

export function createListeningBufferStats(): ListeningBufferStats {
  return { stalls: 0, stallMs: 0, waitStartedAt: null, waitCounted: false, bufferedPctAtStart: null, startCaptured: false, sentFor: null };
}

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

/** The buffering timer was set: a wait starts (a wait already running keeps its start). */
export function bufferWaitStarted(stats: ListeningBufferStats): void {
  if (stats.waitStartedAt !== null) return;
  stats.waitStartedAt = now();
  stats.waitCounted = false;
}

/** The 1 s timer fired and the loading state shows: this wait is a stall. */
export function bufferWaitCounted(stats: ListeningBufferStats): void {
  if (stats.waitStartedAt === null || stats.waitCounted) return;
  stats.waitCounted = true;
  stats.stalls += 1;
}

/** The wait ended (playing, pause, error, ...): add its time only when it was counted. */
export function bufferWaitEnded(stats: ListeningBufferStats): void {
  if (stats.waitStartedAt === null) return;
  if (stats.waitCounted) stats.stallMs += Math.max(0, now() - stats.waitStartedAt);
  stats.waitStartedAt = null;
  stats.waitCounted = false;
}

/** 0–100 of the audio buffered ahead of position 0, or null when the duration is unknown. */
export function bufferedPercent(audio: Pick<HTMLMediaElement, 'duration' | 'buffered'> | null | undefined): number | null {
  if (!audio) return null;
  const duration = Number(audio.duration);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const ranges = audio.buffered;
  if (!ranges || typeof ranges.length !== 'number') return null;
  let end = 0;
  for (let index = 0; index < ranges.length; index += 1) end = Math.max(end, Number(ranges.end(index)) || 0);
  return Math.round(Math.min(100, Math.max(0, (end / duration) * 100)));
}

/** navigator.connection.effectiveType where the browser has it (Chromium), else null. */
export function connectionEffectiveType(): string | null {
  if (typeof navigator === 'undefined') return null;
  const value = (navigator as Navigator & { connection?: { effectiveType?: unknown } }).connection?.effectiveType;
  return typeof value === 'string' && value ? value : null;
}

/** Send the attempt's one event. A second call for the same attempt does nothing. */
export function sendListeningBufferEvent(
  stats: ListeningBufferStats,
  context: { attemptId: string; mode: 'practice' | 'exam' },
  options: { keepalive?: boolean } = {},
): void {
  try {
    if (!context.attemptId || stats.sentFor === context.attemptId) return;
    const api = typeof window === 'undefined' ? undefined : window.api;
    if (!api?.postWith) return;
    stats.sentFor = context.attemptId;
    // A wait still running at submit/pagehide counts up to now.
    const ongoing = stats.waitStartedAt !== null && stats.waitCounted ? Math.max(0, now() - stats.waitStartedAt) : 0;
    const eventData = {
      attempt_id: context.attemptId,
      mode: context.mode,
      stalls: stats.stalls,
      stall_ms: Math.round(stats.stallMs + ongoing),
      buffered_pct_at_start: stats.bufferedPctAtStart,
      effective_type: connectionEffectiveType(),
    };
    void Promise.resolve(api.postWith('/api/analytics/events', { event_name: LISTENING_BUFFER_EVENT, event_data: eventData }, undefined, {
      noRedirect: true,
      ...(options.keepalive ? { keepalive: true } : {}),
    })).catch(() => undefined);
  } catch {
    // Telemetry must never affect the test.
  }
}
