// @ts-check

/** Wall clock and monotonic clock may drift this far apart before the wall clock is held to have jumped. */
export const CLOCK_JUMP_MS = 2000;
/** A sample older than this is read again when the page comes back. */
export const CLOCK_SAMPLE_MAX_AGE_MS = 60_000;

/**
 * Notices that the device clock was changed, or that the device slept (`performance.now()` may stand still then),
 * since the last good server sample. The drift is measured from that sample, so several small steps add up, and only
 * a new good sample clears it.
 *
 * @param {{ wall?: () => number, mono?: () => number }} [clocks]
 */
export function createClockWatch({ wall = () => Date.now(), mono = () => performance.now() } = {}) {
  /** @type {{ wall: number, mono: number } | null} */
  let base = null;
  let sampled = false;
  return {
    /** Call when a usable server sample was taken; `good: false` only sets a first reference to measure from. */
    mark({ good = true } = {}) {
      if (!good && base) return;
      base = { wall: wall(), mono: mono() };
      sampled = good;
    },
    jumped() {
      return base !== null && Math.abs((wall() - base.wall) - (mono() - base.mono)) > CLOCK_JUMP_MS;
    },
    /**
     * What the device clock would show now if nobody had touched it since the reference. While the device sleeps this
     * may stand still, so it can run late, never early.
     */
    steadyNow() {
      return base === null ? wall() : base.wall + (mono() - base.mono);
    },
    /** True when there is no good sample, or the last one is older than CLOCK_SAMPLE_MAX_AGE_MS on either clock. */
    stale() {
      return base === null || !sampled
        || Math.max(Math.abs(wall() - base.wall), mono() - base.mono) > CLOCK_SAMPLE_MAX_AGE_MS;
    },
  };
}
