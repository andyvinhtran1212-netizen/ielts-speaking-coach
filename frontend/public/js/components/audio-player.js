/**
 * frontend/js/components/audio-player.js — Sprint 11.2 (DEBT-LISTENING-
 * MODULE foundation 2/5).
 *
 * Vanilla custom element wrapping a native <audio>. Built for the
 * dictation surface (frontend/pages/listening-dictation.html) but
 * intentionally generic — Sprint 11.3+ gist/T-F/MCQ pages reuse it.
 *
 * Usage:
 *
 *   <audio-player src="https://..." duration-hint="42"></audio-player>
 *
 *   <script type="module" src="/js/components/audio-player.js"></script>
 *
 *   const el = document.querySelector('audio-player');
 *   el.addEventListener('av-audio-ended', () => { ... });
 *
 * Attributes:
 *   src             — initial playable URL (typically a Supabase signed URL).
 *                     Reactive: changing it after mount swaps the source +
 *                     resets the transport.
 *   duration-hint   — optional integer seconds for the total-time readout
 *                     while metadata loads. Native <audio> overwrites this
 *                     on `loadedmetadata`.
 *   refetch-url     — optional URL that, when GET'd, returns
 *                     {audio_signed_url | signed_url | signedURL | audio_url}
 *                     — used to refresh the src transparently when the signed
 *                     URL TTL expires. The dictation page wires this to
 *                     /api/listening/content/{id}; listening review wires it
 *                     to the attempt review or admin preview endpoint.
 *
 * Methods:
 *   play() / pause() — control transport from page JS.
 *   reset()          — seek to 0 and pause.
 *   getCurrentTime() — read the canonical transport position without
 *                      reaching into the component's private _audio field.
 *
 * Events (bubbled + composed so they cross the shadow boundary):
 *   av-audio-play     — playback started
 *   av-audio-pause    — playback paused
 *   av-audio-ended    — playback ran to end (replay-5s does NOT fire this)
 *   av-audio-error    — playback errored AFTER the signed-URL refetch
 *                       retry. Pages may surface a toast.
 *
 * Sprint 11.0 §6 design: matches vocabulary.css `.mode-card` token
 * palette. No new --av- variables. JetBrains Mono for time numerics
 * (same convention as the speaking timer).
 *
 * Signed URL refresh:
 *   Signed audio URLs expire per endpoint TTL (e.g. 2h on Listening test
 *   review, 1h on legacy content endpoints). If <audio> errors AND a
 *   refetch-url attribute is set, we GET it once via window.api.getWith
 *   (noRedirect: true) when available, swap src silently, restore position
 *   & playing state on loadedmetadata, and reset the retry latch once
 *   playing resumes. An error before playing surfaces av-audio-error.
 */

import { segmentStopDelayMs } from './media-segment-stop.js';

const STYLE = /* css */ `
:host {
  display: block;
  font-family: var(--av-font-sans);
  color: var(--av-text-primary);
}
.av-player {
  display: flex;
  flex-direction: column;
  gap: var(--av-space-3);
  padding: var(--av-space-4) var(--av-space-6);
  background: var(--av-surface-card);
  border: 1px solid var(--av-border-default);
  border-radius: var(--av-radius-lg);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}
.av-row {
  display: flex;
  align-items: center;
  gap: var(--av-space-3);
}
.av-row--main { gap: var(--av-space-4); }

.av-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: var(--av-radius-pill);
  border: 1px solid var(--av-border-default);
  background: var(--av-surface-card);
  color: var(--av-text-primary);
  cursor: pointer;
  transition: background var(--av-duration-fast) var(--av-easing-default),
              border-color var(--av-duration-fast) var(--av-easing-default);
  padding: 0;
}
.av-btn:hover { border-color: var(--av-brand-teal-700); }
.av-btn:focus-visible {
  outline: 2px solid var(--av-brand-teal-700);
  outline-offset: 2px;
}
.av-btn--primary {
  width: 52px;
  height: 52px;
  background: var(--av-brand-teal-700);
  border-color: var(--av-brand-teal-700);
  color: var(--av-text-on-primary);
}
.av-btn--primary:hover { background: var(--av-brand-teal-800); }
.av-btn svg { width: 20px; height: 20px; }
.av-btn--primary svg { width: 22px; height: 22px; }

.av-scrub {
  flex: 1;
  min-width: 0;
  -webkit-appearance: none;
  appearance: none;
  height: 6px;
  background: var(--av-surface-sunken);
  border-radius: var(--av-radius-pill);
  cursor: pointer;
}
.av-scrub::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 16px; height: 16px;
  background: var(--av-brand-teal-700);
  border-radius: 50%;
  cursor: pointer;
}
.av-scrub::-moz-range-thumb {
  width: 16px; height: 16px;
  background: var(--av-brand-teal-700);
  border-radius: 50%;
  border: none;
  cursor: pointer;
}

.av-time {
  font-family: var(--av-font-mono);
  font-size: var(--av-fs-sm);
  color: var(--av-text-secondary);
  min-width: 80px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.av-speeds { display: inline-flex; gap: var(--av-space-1); }
.av-speed-btn {
  font-family: var(--av-font-mono);
  font-size: var(--av-fs-xs);
  padding: 4px 10px;
  border-radius: var(--av-radius-md);
  border: 1px solid var(--av-border-default);
  background: transparent;
  color: var(--av-text-secondary);
  cursor: pointer;
  transition: all var(--av-duration-fast) var(--av-easing-default);
}
.av-speed-btn:hover { color: var(--av-text-primary); }
.av-speed-btn[aria-pressed="true"] {
  background: var(--av-brand-teal-700);
  color: var(--av-text-on-primary);
  border-color: var(--av-brand-teal-700);
}

.av-meta {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: var(--av-fs-xs);
  color: var(--av-text-muted);
  text-transform: uppercase;
  letter-spacing: var(--av-tracking-widest);
}

/* OPT-IN compact variant (listening review bottom chrome): collapse the two
   stacked rows into ONE low row and blend into the host surface — roughly
   halves the player height. Default (no [compact]) is unchanged, so every other
   caller (the live test player, etc.) keeps the full two-row layout. */
:host([compact]) .av-player {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--av-space-3);
  padding: var(--av-space-2) 0;
  background: transparent;
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
:host([compact]) .av-row--main { flex: 1 1 320px; min-width: 0; gap: var(--av-space-3); }
:host([compact]) .av-btn { width: 36px; height: 36px; }
:host([compact]) .av-btn--primary { width: 40px; height: 40px; }
:host([compact]) .av-meta { flex: 0 0 auto; text-transform: none; letter-spacing: normal; }
:host([compact]) .av-meta > span:first-child { display: none; }   /* hide the "Speed" word */

/* Narrow player (phones, or a narrow column on any screen): the scrubber shared
   its row with two buttons and the clock and shrank to nothing. It gets its own
   full-width row, and a 24px touch area around the same 6px line. The intrinsic
   width keeps the host from collapsing inside a flex row. [compact] is unchanged. */
:host(:not([compact])) { container-type: inline-size; contain-intrinsic-inline-size: 240px; }
@container (max-width: 480px) {
  .av-row--main { flex-wrap: wrap; row-gap: var(--av-space-1); }
  .av-time { margin-left: auto; }
  .av-scrub {
    order: 1;
    flex: 1 0 100%;
    box-sizing: border-box;
    height: 24px;
    margin: 0;
    padding: 9px 0;
    background-clip: content-box;
    border-radius: 0;
  }
}
/* A 320px phone: less side padding keeps the line above 200px. */
@container (max-width: 250px) {
  .av-player { padding-inline: var(--av-space-3); }
}

[hidden] { display: none !important; }
`;

const TEMPLATE = /* html */ `
<div class="av-player" role="group" aria-label="Audio player">
  <div class="av-row av-row--main">
    <button class="av-btn av-btn--primary" id="btn-play" type="button" aria-label="Phát">
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" id="icon-play">
        <path d="M8 5v14l11-7z"/>
      </svg>
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" id="icon-pause" hidden>
        <path d="M6 4h4v16H6zM14 4h4v16h-4z"/>
      </svg>
    </button>
    <button class="av-btn" id="btn-replay" type="button" aria-label="Tua lại 5 giây">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
           stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8"/>
        <path d="M3 3v5h5"/>
      </svg>
    </button>
    <input class="av-scrub" id="scrub" type="range" min="0" max="0" step="0.1" value="0"
           aria-label="Tiến độ phát">
    <span class="av-time" id="time">0:00 / 0:00</span>
  </div>
  <div class="av-row av-meta">
    <span>Speed</span>
    <span class="av-speeds" role="group" aria-label="Tốc độ phát">
      <button class="av-speed-btn" data-speed="0.75" type="button" aria-pressed="false">0.75x</button>
      <button class="av-speed-btn" data-speed="1" type="button" aria-pressed="true">1x</button>
      <button class="av-speed-btn" data-speed="1.25" type="button" aria-pressed="false">1.25x</button>
    </span>
  </div>
</div>
`;

function _fmt(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

let _activeMediaOwner = null;

export class AverAudioPlayer extends HTMLElement {
  // Sprint 11.3 — segment-mode attributes added: segment-start, segment-end,
  // auto-loop. When segment-start is set, playback is constrained to the
  // [segment-start, segment-end] window — auto-pauses at the end, replay
  // button rewinds to segment-start (not -5s), scrub + time readout are
  // segment-local.
  static get observedAttributes() {
    return ['src', 'duration-hint', 'refetch-url',
            'segment-start', 'segment-end', 'auto-loop', 'media-title'];
  }

  constructor() {
    super();
    this._audio = null;
    this._refetched = false;
    this._srcSeq = 0;
    this._refreshRestoreHandler = null;
    this._pendingRefresh = null;
    this._loopTimer = null;
    this._segmentTimer = null;
  }

  get mediaElement() { return this._audio; }

  connectedCallback() {
    if (this._mounted) return;
    this._mounted = true;

    const shadow = this.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${STYLE}</style>${TEMPLATE}`;

    this._audio = new Audio();
    this._audio.preload = 'metadata';

    this._$ = (id) => shadow.getElementById(id);
    this._bindControls();
    this._bindAudio();
    this._applySrc(this.getAttribute('src'));
    this._applyDurationHint(this.getAttribute('duration-hint'));
    this._syncIcon();
  }

  disconnectedCallback() {
    this._clearPlaybackTimers();
    this._clearRefreshRestore();
    this._pendingRefresh = null;
    this._srcSeq += 1;
    this._releaseMediaSession();
    if (this._audio) {
      try { this._audio.pause(); } catch { /* swallow */ }
      this._audio.src = '';
      this._audio = null;
    }
  }

  attributeChangedCallback(name, _old, val) {
    if (!this._mounted) return;
    if (name === 'src') {
      this._refetched = false;
      this._pendingRefresh = null;
      this._applySrc(val);
    } else if (name === 'duration-hint') {
      this._applyDurationHint(val);
    } else if (name === 'segment-start' || name === 'segment-end') {
      this._clearPlaybackTimers();
      this._applySegmentBounds();
      this._scheduleSegmentEnd();
    } else if (name === 'auto-loop') {
      if (this._loopTimer) { clearTimeout(this._loopTimer); this._loopTimer = null; }
    } else if (name === 'media-title' && _activeMediaOwner === this) {
      if (this._hasMediaSession()) this._syncMediaMetadata();
      else this._releaseMediaSession();
    }
  }

  // ── Public methods ────────────────────────────────────────────────

  play() {
    if (!this._audio) return;
    this._clearPlaybackTimers();
    if (this._pendingRefresh) this._pendingRefresh.wantPlay = true;
    // A final clip whose stored end is at/after the media end stops on the
    // native `ended` with currentTime = duration < end. play() on ended media
    // restarts at 0:00, so treat `ended` as the clip end too.
    if (this._isSegmentMode() && (this._audio.ended || this._audio.currentTime >= this._segmentEnd() - 0.01)) {
      const start = this._segmentStart();
      this._audio.currentTime = start;
      if (this._pendingRefresh) this._pendingRefresh.targetTime = start;
    }
    const playback = this._audio.play();
    this._scheduleSegmentEnd();
    return playback;
  }
  pause() {
    this._clearPlaybackTimers();
    if (this._pendingRefresh) this._pendingRefresh.wantPlay = false;
    if (this._audio) this._audio.pause();
  }
  getCurrentTime() {
    const value = this._audio?.currentTime;
    return Number.isFinite(value) ? value : null;
  }
  reset() {
    if (!this._audio) return;
    this._clearPlaybackTimers();
    const start = this._segmentStart();
    if (this._pendingRefresh) {
      this._pendingRefresh.targetTime = start;
      this._pendingRefresh.wantPlay = false;
    } else {
      this._clearRefreshRestore();
    }
    this._audio.pause();
    this._audio.currentTime = start;
  }
  // Seek and start playback. Callers choose bounded replay with segment attrs,
  // or continuous playback by removing both bounds before seeking.
  seekTo(sec) {
    if (!this._audio) return;
    this._clearPlaybackTimers();
    const t = Math.max(0, Number(sec) || 0);
    if (this._pendingRefresh) {
      this._pendingRefresh.targetTime = t;
      this._pendingRefresh.wantPlay = true;
    } else {
      this._clearRefreshRestore();
    }
    try { this._audio.currentTime = t; } catch (e) { /* metadata not ready yet */ }
    this._audio.play().catch(() => { /* error event handles it */ });
  }

  // ── Segment helpers ────────────────────────────────────────────────

  _segmentStart() {
    const v = Number(this.getAttribute('segment-start'));
    return Number.isFinite(v) && v >= 0 ? v : 0;
  }
  _segmentEnd() {
    const v = Number(this.getAttribute('segment-end'));
    return Number.isFinite(v) && v > 0 ? v : null;
  }
  _isSegmentMode() {
    return this.hasAttribute('segment-start') && this._segmentEnd() != null;
  }
  _isAutoLoop() {
    // ABSENT means off. This used to read `(getAttribute(...) || '')`, which
    // turns a missing attribute into '' — the same value a bare `auto-loop`
    // produces — so looping was ON by default and removeAttribute('auto-loop')
    // did nothing. Every caller reads that call as "stop looping": the practice
    // runner uses it to keep a question from repeating before it is answered,
    // and the dictation session uses it to stop a settled segment. Both were
    // silently looping anyway.
    const raw = this.getAttribute('auto-loop');
    if (raw === null) return false;
    const v = raw.toLowerCase();
    return v === '' || v === 'true' || v === '1';   // bare attribute counts as on
  }

  _clearPlaybackTimers() {
    if (this._loopTimer) { clearTimeout(this._loopTimer); this._loopTimer = null; }
    if (this._segmentTimer) { clearTimeout(this._segmentTimer); this._segmentTimer = null; }
  }

  _enforceSegmentEnd() {
    const a = this._audio;
    if (!a || !this._isSegmentMode()) return;
    const end = this._segmentEnd();
    if (a.currentTime < end - 0.01) return;
    const wasPlaying = !a.paused;
    if (wasPlaying) a.pause();
    if (a.currentTime !== end) a.currentTime = end;
    if (wasPlaying && this._isAutoLoop()) {
      if (this._loopTimer) clearTimeout(this._loopTimer);
      this._loopTimer = setTimeout(() => {
        this._loopTimer = null;
        if (!this._audio || !this._audio.paused || !this._isSegmentMode() || !this._isAutoLoop()) return;
        this._audio.currentTime = this._segmentStart();
        this._audio.play().catch(() => {});
      }, 500);
    }
  }

  // Native timeupdate can arrive too slowly for a short answer clip. Schedule
  // the boundary using playbackRate, then recheck actual media time to avoid
  // ending early while the audio is buffering. Seeks/rate changes reschedule.
  _scheduleSegmentEnd() {
    if (this._segmentTimer) { clearTimeout(this._segmentTimer); this._segmentTimer = null; }
    const a = this._audio;
    if (!a || a.paused || !this._isSegmentMode()) return;
    this._segmentTimer = setTimeout(() => {
      this._segmentTimer = null;
      this._enforceSegmentEnd();
      this._scheduleSegmentEnd();
    }, segmentStopDelayMs(a.currentTime, this._segmentEnd(), a.playbackRate));
  }

  _applySegmentBounds() {
    if (!this._audio) return;
    if (!this._isSegmentMode()) {
      // Segment mode was CLEARED (segment-start/-end removed) → restore the
      // full-track scrub range. Without this the scrubber stays capped to
      // the previous clip's [start, end] — e.g. a dictation test where some
      // sections are timed and others fall back to free scrub.
      this._$('scrub').min = 0;
      this._$('scrub').max = this._audio.duration || 0;
      this._updateTimeReadout();
      return;
    }
    const start = this._segmentStart();
    const end = this._segmentEnd();
    // Snap currentTime into the new window.
    if (this._audio.currentTime < start || this._audio.currentTime >= end) {
      this._audio.currentTime = start;
    }
    this._$('scrub').min = start;
    this._$('scrub').max = end;
    this._updateTimeReadout();
  }

  _updateTimeReadout() {
    if (!this._audio) return;
    if (this._isSegmentMode()) {
      const start = this._segmentStart();
      const end = this._segmentEnd();
      const cur = Math.max(0, (this._audio.currentTime || 0) - start);
      const span = Math.max(0, end - start);
      this._$('time').textContent = `${_fmt(cur)} / ${_fmt(span)}`;
    } else {
      this._$('time').textContent =
        `${_fmt(this._audio.currentTime)} / ${_fmt(this._audio.duration)}`;
    }
  }

  // ── Internals ─────────────────────────────────────────────────────

  _clearRefreshRestore() {
    if (this._refreshRestoreHandler && this._audio) {
      this._audio.removeEventListener('loadedmetadata', this._refreshRestoreHandler);
    }
    this._refreshRestoreHandler = null;
  }

  _applySrc(url) {
    if (!this._audio) return;
    this._clearPlaybackTimers();
    this._clearRefreshRestore();
    this._srcSeq += 1;
    if (!url) { this._audio.src = ''; return; }
    this._audio.src = url;
    this._audio.load();
  }

  _applyDurationHint(val) {
    const hint = Number(val);
    if (Number.isFinite(hint) && hint > 0 && this._audio && !Number.isFinite(this._audio.duration)) {
      if (!this._isSegmentMode()) {
        this._$('scrub').max = hint;
        this._$('time').textContent = `0:00 / ${_fmt(hint)}`;
      }
    }
  }

  /**
   * Sprint 11.3 Bug 1 fix — drive icon visibility off audio.paused via
   * the `hidden` HTML attribute (not the IDL property). The IDL `hidden`
   * setter on SVG elements is flaky in some browsers; an explicit
   * setAttribute/removeAttribute always reflects to the CSS `[hidden]`
   * rule and produces the visible swap. Called from play+pause events
   * AND any state-changing entry point so the icon is always in sync.
   */
  _syncIcon() {
    if (!this._audio) return;
    const playEl = this._$('icon-play');
    const pauseEl = this._$('icon-pause');
    const btn = this._$('btn-play');
    if (!playEl || !pauseEl || !btn) return;
    if (this._audio.paused) {
      playEl.removeAttribute('hidden');
      pauseEl.setAttribute('hidden', '');
      btn.setAttribute('aria-label', 'Phát');
      btn.setAttribute('data-state', 'paused');
    } else {
      playEl.setAttribute('hidden', '');
      pauseEl.removeAttribute('hidden');
      btn.setAttribute('aria-label', 'Tạm dừng');
      btn.setAttribute('data-state', 'playing');
    }
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, {
      bubbles: true, composed: true, detail: detail || null,
    }));
  }

  _bindControls() {
    this._$('btn-play').addEventListener('click', () => {
      if (this._audio.paused) this.play().catch(() => { /* error event handles */ });
      else this.pause();
    });

    this._$('btn-replay').addEventListener('click', () => {
      if (!this._audio) return;
      this._clearPlaybackTimers();
      // Segment mode: rewind to segment start (common dictation pattern).
      // Free mode: rewind 5s.
      const target = this._isSegmentMode()
        ? this._segmentStart()
        : Math.max(0, (this._audio.currentTime || 0) - 5);
      if (!this._audio.paused) this._audio.dispatchEvent(new Event('aver-drill-replay'));
      if (this._pendingRefresh) {
        this._pendingRefresh.targetTime = target;
        this._pendingRefresh.wantPlay = true;
      }
      this._audio.currentTime = target;
      if (this._audio.paused) this._audio.play().catch(() => {});
    });

    this._$('scrub').addEventListener('input', (e) => {
      if (!this._audio) return;
      this._clearPlaybackTimers();
      let t = Number(e.target.value);
      if (this._isSegmentMode()) {
        const start = this._segmentStart();
        const end = this._segmentEnd();
        if (t < start) t = start;
        if (t > end) t = end;
      }
      if (this._pendingRefresh) this._pendingRefresh.targetTime = t;
      this._audio.currentTime = t;
    });

    this.shadowRoot.querySelectorAll('.av-speed-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rate = Number(btn.dataset.speed);
        if (!Number.isFinite(rate)) return;
        this._audio.playbackRate = rate;
        // Loading a new src puts playbackRate back to this one.
        this._audio.defaultPlaybackRate = rate;
        this.shadowRoot.querySelectorAll('.av-speed-btn').forEach((b) => {
          b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
      });
    });
  }

  _bindAudio() {
    const a = this._audio;

    a.addEventListener('loadedmetadata', () => {
      if (this._isSegmentMode()) {
        this._applySegmentBounds();
      } else {
        this._$('scrub').max = a.duration || 0;
      }
      this._updateTimeReadout();
      this._syncMediaPositionState();
    });

    a.addEventListener('timeupdate', () => {
      this._$('scrub').value = a.currentTime || 0;
      this._updateTimeReadout();
      this._enforceSegmentEnd();
    });

    a.addEventListener('play', () => {
      this._scheduleSegmentEnd();
      this._syncIcon();
      if (this._hasMediaSession()) {
        this._claimMediaSession();
      } else if (_activeMediaOwner && _activeMediaOwner !== this) {
        _activeMediaOwner._releaseMediaSession();
      }
      this._emit('av-audio-play');
    });

    a.addEventListener('playing', () => {
      // Only allow another signed-URL refresh after the refreshed source
      // actually begins playing; immediate failure still emits av-audio-error.
      this._refetched = false;
    });

    a.addEventListener('pause', () => {
      if (this._segmentTimer) { clearTimeout(this._segmentTimer); this._segmentTimer = null; }
      this._syncIcon();
      if (_activeMediaOwner === this && this._hasMediaSession()) {
        try { navigator.mediaSession.playbackState = 'paused'; } catch { /* swallow */ }
        this._syncMediaPositionState();
      }
      this._emit('av-audio-pause');
    });

    a.addEventListener('ended', () => {
      this._clearPlaybackTimers();
      this._syncIcon();
      if (_activeMediaOwner === this && this._hasMediaSession()) {
        try { navigator.mediaSession.playbackState = 'none'; } catch { /* swallow */ }
      }
      this._emit('av-audio-ended');
    });

    a.addEventListener('seeking', () => {
      if (this._segmentTimer) { clearTimeout(this._segmentTimer); this._segmentTimer = null; }
    });
    a.addEventListener('seeked', () => {
      this._enforceSegmentEnd();
      this._scheduleSegmentEnd();
      this._syncMediaPositionState();
    });
    a.addEventListener('ratechange', () => {
      this._scheduleSegmentEnd();
      this._syncMediaPositionState();
    });

    a.addEventListener('error', () => {
      if (this._pendingRefresh && !this._pendingRefresh.applied) {
        // Refresh fetch for this expired URL is still awaiting; ignore repeat
        // error events triggered while the old src is still attached.
        return;
      }
      const refetchUrl = this.getAttribute('refetch-url');
      if (!this._refetched && refetchUrl) {
        this._refetched = true;
        const prevTime = Number.isFinite(a.currentTime) && a.currentTime > 0 ? a.currentTime : 0;
        const wasPlaying = !a.paused;
        const token = { targetTime: prevTime, wantPlay: wasPlaying, applied: false };
        this._pendingRefresh = token;
        this._refreshSignedUrl(refetchUrl, token).catch(() => {
          if (this._pendingRefresh === token) {
            this._pendingRefresh = null;
            this._emit('av-audio-error');
          }
        });
        return;
      }
      this._pendingRefresh = null;
      this._emit('av-audio-error');
    });
  }

  async _fetchRefetchPayload(refetchUrl) {
    // Prefer getWith({ noRedirect: true }) so an expired session (401)
    // raises to av-audio-error instead of redirecting mid-review.
    if (typeof window !== 'undefined' && window.api) {
      if (typeof window.api.getWith === 'function') {
        return await window.api.getWith(refetchUrl, undefined, { noRedirect: true });
      }
      if (typeof window.api.get === 'function') {
        return await window.api.get(refetchUrl);
      }
    }
    // Fallback: raw fetch (no auth header — only works for public endpoints).
    const r = await fetch(refetchUrl);
    if (!r.ok) throw new Error(`refetch HTTP ${r.status}`);
    return await r.json();
  }

  async _refreshSignedUrl(refetchUrl, tokenArg = null) {
    const a = this._audio;
    if (!a) return;
    const token = tokenArg || {
      targetTime: Number.isFinite(a.currentTime) && a.currentTime > 0 ? a.currentTime : 0,
      wantPlay: !a.paused,
      applied: false,
    };
    if (!tokenArg) this._pendingRefresh = token;
    const seq = this._srcSeq;

    const data = await this._fetchRefetchPayload(refetchUrl);
    if (!this._audio || this._srcSeq !== seq || this._pendingRefresh !== token) return;

    const fresh = data && (
      data.audio_signed_url || data.signed_url || data.signedURL || data.audio_url
    );
    if (!fresh) throw new Error('refetch payload missing audio_signed_url');

    this._applySrc(fresh);
    token.applied = true;

    const restore = () => {
      if (this._refreshRestoreHandler === restore) this._refreshRestoreHandler = null;
      const latest = this._pendingRefresh;
      this._pendingRefresh = null;
      if (!this._audio || !latest) return;
      let target = latest.targetTime;
      if (Number.isFinite(this._audio.duration) && this._audio.duration >= 0) {
        target = Math.min(target, this._audio.duration);
      }
      if (this._isSegmentMode()) {
        target = Math.max(this._segmentStart(), Math.min(target, this._segmentEnd()));
      }
      target = Math.max(0, target);
      if (target > 0 || this._isSegmentMode()) {
        this._audio.currentTime = target;
        const scrub = this._$('scrub');
        if (scrub) scrub.value = target;
        this._updateTimeReadout();
      }
      if (latest.wantPlay) {
        Promise.resolve(this._audio.play()).catch(() => {});
      }
    };
    this._refreshRestoreHandler = restore;
    this._audio.addEventListener('loadedmetadata', restore, { once: true });
  }

  // ── MediaSession (lock-screen / notification controls; opt-in via media-title) ──

  _hasMediaSession() {
    const title = this.getAttribute('media-title');
    return Boolean(typeof title === 'string' && title.trim())
      && typeof navigator !== 'undefined'
      && Boolean(navigator.mediaSession);
  }

  _syncMediaMetadata() {
    if (!this._hasMediaSession()) return;
    const title = this.getAttribute('media-title').trim();
    const ms = navigator.mediaSession;
    try {
      ms.metadata = typeof MediaMetadata === 'function'
        ? new MediaMetadata({ title, artist: 'Aver Learning' })
        : { title, artist: 'Aver Learning' };
    } catch { /* swallow */ }
  }

  _claimMediaSession() {
    if (!this._audio || !this._hasMediaSession()) return;
    const ms = navigator.mediaSession;
    _activeMediaOwner = this;
    this._syncMediaMetadata();
    if (typeof ms.setActionHandler === 'function') {
      const bind = (action, fn) => {
        try { ms.setActionHandler(action, fn); } catch { /* unsupported action */ }
      };
      bind('play', () => {
        if (!this._audio) return;
        this.play()?.catch?.(() => {});
      });
      bind('pause', () => {
        if (!this._audio) return;
        this.pause();
      });
      bind('seekbackward', (details) => {
        if (!this._audio) return;
        const step = Number.isFinite(details?.seekOffset) && details.seekOffset > 0 ? details.seekOffset : 10;
        this._seekBy(-step);
      });
      bind('seekforward', (details) => {
        if (!this._audio) return;
        const step = Number.isFinite(details?.seekOffset) && details.seekOffset > 0 ? details.seekOffset : 10;
        this._seekBy(step);
      });
    }
    try { ms.playbackState = 'playing'; } catch { /* swallow */ }
    this._syncMediaPositionState();
  }

  _releaseMediaSession() {
    if (_activeMediaOwner !== this) return;
    _activeMediaOwner = null;
    if (typeof navigator === 'undefined' || !navigator.mediaSession) return;
    const ms = navigator.mediaSession;
    if (typeof ms.setActionHandler === 'function') {
      for (const action of ['play', 'pause', 'seekbackward', 'seekforward']) {
        try { ms.setActionHandler(action, null); } catch { /* unsupported action */ }
      }
    }
    try { ms.metadata = null; } catch { /* swallow */ }
    try { ms.playbackState = 'none'; } catch { /* swallow */ }
    try { ms.setPositionState?.(); } catch { /* swallow */ }
  }

  _seekBy(delta) {
    const a = this._audio;
    if (!a) return;
    const offset = Number(delta);
    if (!Number.isFinite(offset)) return;
    this._clearPlaybackTimers();
    const cur = this._pendingRefresh && Number.isFinite(this._pendingRefresh.targetTime)
      ? this._pendingRefresh.targetTime
      : (Number.isFinite(a.currentTime) ? a.currentTime : 0);
    let target = cur + offset;
    if (this._isSegmentMode()) {
      const start = this._segmentStart();
      const rawEnd = this._segmentEnd();
      const end = Number.isFinite(a.duration) && a.duration >= start ? Math.min(rawEnd, a.duration) : rawEnd;
      target = Math.min(end, Math.max(start, target));
    } else {
      const max = Number.isFinite(a.duration) && a.duration >= 0 ? a.duration : Infinity;
      target = Math.min(max, Math.max(0, target));
    }
    if (this._pendingRefresh) this._pendingRefresh.targetTime = target;
    try { a.currentTime = target; } catch { /* metadata not ready yet */ }
    this._updateTimeReadout();
    if (!a.paused) this._scheduleSegmentEnd();
    this._syncMediaPositionState();
  }

  _syncMediaPositionState() {
    const a = this._audio;
    if (!a || _activeMediaOwner !== this || !this._hasMediaSession()) return;
    const ms = navigator.mediaSession;
    if (typeof ms.setPositionState !== 'function') return;
    const duration = Number(a.duration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    const rate = Number(a.playbackRate);
    if (!Number.isFinite(rate) || rate <= 0) return;
    const rawPos = Number(a.currentTime);
    const position = Number.isFinite(rawPos) ? Math.min(duration, Math.max(0, rawPos)) : 0;
    try {
      ms.setPositionState({ duration, playbackRate: rate, position });
    } catch { /* swallow invalid/unsupported state */ }
  }
}

if (!customElements.get('audio-player')) {
  customElements.define('audio-player', AverAudioPlayer);
}
