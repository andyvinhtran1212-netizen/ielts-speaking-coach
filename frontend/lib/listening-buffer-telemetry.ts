// D-441 LIS-AUDIO-BUFFER-EVENT-1 (kho 80, step A): count how often Listening
// test audio has to wait for data, so step B (preload) can be decided on
// numbers. Best-effort events through the existing POST /api/analytics/events.
// It never throws, is never awaited by the test flow, and carries no user
// agent, answers or learner details.
//
// Counting rule (HOLD on #3532): the numbers are per attempt, not per page
// load. They are kept in sessionStorage under the attempt id, so a reload or a
// return to the same attempt in this tab continues the same totals. Every
// event carries the running totals and a kind: 'final' (after the submit
// request, at most once per attempt) or 'partial' (on pagehide while the test
// is open). A report takes ONE event per attempt: the 'final' one when it
// exists, otherwise the latest 'partial'.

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
  /** The attempt's 'final' event was sent (kept across reloads). */
  finalSent: boolean;
  /** The running totals last sent as 'partial', so a repeated pagehide sends nothing new. */
  lastPartial: string | null;
}

export function createListeningBufferStats(): ListeningBufferStats {
  return { stalls: 0, stallMs: 0, waitStartedAt: null, waitCounted: false, bufferedPctAtStart: null, startCaptured: false, finalSent: false, lastPartial: null };
}

const STORAGE_PREFIX = 'listening-buffer:';

function storage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

function nonNegative(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

/** The attempt's totals so far in this tab (a reload or return to the same attempt continues them). */
export function loadListeningBufferStats(attemptId: string | null | undefined): ListeningBufferStats {
  const stats = createListeningBufferStats();
  if (!attemptId) return stats;
  try {
    const raw = storage()?.getItem(STORAGE_PREFIX + attemptId);
    if (!raw) return stats;
    const saved = JSON.parse(raw) ?? {};
    stats.stalls = Math.floor(nonNegative(saved.stalls));
    stats.stallMs = nonNegative(saved.stallMs);
    const pct = Number(saved.bufferedPctAtStart);
    stats.bufferedPctAtStart = saved.bufferedPctAtStart === null || !Number.isFinite(pct) ? null : Math.min(100, Math.max(0, pct));
    stats.startCaptured = saved.startCaptured === true;
    stats.finalSent = saved.finalSent === true;
    stats.lastPartial = typeof saved.lastPartial === 'string' ? saved.lastPartial : null;
  } catch {
    // Unreadable totals start from zero.
  }
  return stats;
}

function ongoingMs(stats: ListeningBufferStats): number {
  return stats.waitStartedAt !== null && stats.waitCounted ? Math.max(0, now() - stats.waitStartedAt) : 0;
}

/** Keep the totals for this attempt; a wait still running counts up to now. */
export function saveListeningBufferStats(stats: ListeningBufferStats, attemptId: string | null | undefined): void {
  if (!attemptId) return;
  try {
    storage()?.setItem(STORAGE_PREFIX + attemptId, JSON.stringify({
      stalls: stats.stalls,
      stallMs: stats.stallMs + ongoingMs(stats),
      bufferedPctAtStart: stats.bufferedPctAtStart,
      startCaptured: stats.startCaptured,
      finalSent: stats.finalSent,
      lastPartial: stats.lastPartial,
    }));
  } catch {
    // Without storage the totals cover this page load only.
  }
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

/** Ranges this close count as one continuous stretch (browsers report tiny gaps). */
const RANGE_JOIN_SECONDS = 0.5;

/**
 * 0–100 of the audio still to play that is buffered without a gap from the
 * play position (0 on a fresh start, the resume point on a resumed attempt),
 * or null when the duration is unknown. A buffered stretch further on, after
 * a gap, does not count: playback would still have to wait at the gap.
 */
export function bufferedPercent(audio: Pick<HTMLMediaElement, 'duration' | 'buffered' | 'currentTime'> | null | undefined): number | null {
  if (!audio) return null;
  const duration = Number(audio.duration);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const ranges = audio.buffered;
  if (!ranges || typeof ranges.length !== 'number') return null;
  const rawPosition = Number(audio.currentTime);
  const position = Number.isFinite(rawPosition) ? Math.min(duration, Math.max(0, rawPosition)) : 0;
  const remaining = duration - position;
  if (remaining <= 0) return 100;
  const spans: Array<[number, number]> = [];
  for (let index = 0; index < ranges.length; index += 1) {
    const start = Number(ranges.start(index));
    const end = Number(ranges.end(index));
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) spans.push([start, end]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let reach = position;
  for (const [start, end] of spans) {
    if (start > reach + RANGE_JOIN_SECONDS) break;
    if (end > reach) reach = end;
  }
  return Math.round(Math.min(100, Math.max(0, ((Math.min(reach, duration) - position) / remaining) * 100)));
}

/** navigator.connection.effectiveType where the browser has it (Chromium), else null. */
export function connectionEffectiveType(): string | null {
  if (typeof navigator === 'undefined') return null;
  const value = (navigator as Navigator & { connection?: { effectiveType?: unknown } }).connection?.effectiveType;
  return typeof value === 'string' && value ? value : null;
}

/**
 * Send the attempt's running totals. 'final' goes at most once per attempt;
 * 'partial' goes only before the final one and only when the totals changed
 * since the last partial. The totals are saved for this attempt either way.
 */
export function sendListeningBufferEvent(
  stats: ListeningBufferStats,
  context: { attemptId: string; mode: 'practice' | 'exam' },
  options: { keepalive?: boolean; kind?: 'final' | 'partial' } = {},
): void {
  try {
    const kind = options.kind ?? 'final';
    if (!context.attemptId || stats.finalSent) return;
    const api = typeof window === 'undefined' ? undefined : window.api;
    if (!api?.postWith) return;
    // A wait still running at submit/pagehide counts up to now.
    const totals = {
      stalls: stats.stalls,
      stall_ms: Math.round(stats.stallMs + ongoingMs(stats)),
      buffered_pct_at_start: stats.bufferedPctAtStart,
    };
    if (kind === 'partial') {
      const snapshot = JSON.stringify(totals);
      if (stats.lastPartial === snapshot) return;
      stats.lastPartial = snapshot;
    } else {
      stats.finalSent = true;
    }
    saveListeningBufferStats(stats, context.attemptId);
    const eventData = {
      attempt_id: context.attemptId,
      kind,
      mode: context.mode,
      ...totals,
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
