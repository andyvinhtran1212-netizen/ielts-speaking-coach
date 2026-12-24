/**
 * frontend/tests/audio-player.test.mjs
 *
 * Sprint 11.2 — pin the <audio-player> web component contract
 * (DEBT-LISTENING-MODULE foundation 2/5).
 *
 * Sentinel-string match against the source — same pattern as
 * listening-page-shell.test.mjs + chrome-unification-canonical.test.mjs.
 * Avoids needing a DOM. Catches:
 *   - the custom-element registration being lost in a refactor
 *   - the play / pause / scrub / time / speed / replay-5s controls
 *     being accidentally removed
 *   - the signed-URL refetch logic being dropped (silent breakage
 *     after the 1h TTL expires)
 *   - the bubbling+composed event names being renamed without
 *     updating dictation page listeners
 *   - the design tokens being replaced with hardcoded colors (Sprint
 *     11.0 §1C — no new CSS bucket; component uses canonical tokens)
 */

import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_PATH = join(__dirname, '..', 'js', 'components', 'audio-player.js');
const SRC = readFileSync(SRC_PATH, 'utf8');


describe('Sprint 11.2 — <audio-player> contract', () => {

  it('registers the custom element `audio-player`', () => {
    assert.match(SRC, /customElements\.define\(\s*['"]audio-player['"]/);
    // Guarded against double-define (vital because the dictation page
    // imports the module via <script type="module"> on every nav).
    assert.match(SRC, /customElements\.get\(\s*['"]audio-player['"]/);
  });

  it('observes src, duration-hint, refetch-url + Sprint 11.3 segment attrs', () => {
    const m = SRC.match(/observedAttributes[^[]*\[([^\]]+)\]/s);
    assert.ok(m, 'observedAttributes getter missing');
    const list = m[1];
    for (const attr of ['src', 'duration-hint', 'refetch-url',
                        'segment-start', 'segment-end', 'auto-loop']) {
      assert.match(list, new RegExp(`['"]${attr}['"]`), `observedAttributes missing ${attr}`);
    }
  });

  it('ships play / pause / scrub / time controls + 3 speed presets', () => {
    // Primary play button + replay-5s button by id.
    assert.match(SRC, /id="btn-play"/);
    assert.match(SRC, /id="btn-replay"/);
    // Scrub range input + time readout.
    assert.match(SRC, /id="scrub"[^>]*type="range"/);
    assert.match(SRC, /id="time"/);
    // 3 speed presets covering Sprint 11.0 §6 dictation requirement.
    for (const speed of ['0.75', '1', '1.25']) {
      assert.match(SRC, new RegExp(`data-speed="${speed}"`), `speed ${speed}x button missing`);
    }
  });

  it('restores full-track scrub bounds when segment mode is cleared', () => {
    // Removing segment-start/-end (e.g. a dictation test switching from a
    // timed section to a free-scrub one) must reset scrub.min=0 /
    // scrub.max=duration — otherwise the slider stays capped to the prior
    // clip's window. _applySegmentBounds handles the !segmentMode branch.
    const m = /_applySegmentBounds\(\)\s*\{([\s\S]+?)\n {2}\}/m.exec(SRC);
    assert.ok(m, '_applySegmentBounds body not found');
    assert.match(m[1], /!this\._isSegmentMode\(\)/);
    assert.match(m[1], /scrub'\)\.min\s*=\s*0/);
    assert.match(m[1], /scrub'\)\.max\s*=\s*this\._audio\.duration/);
  });

  it('replay-5s rewinds exactly 5 seconds', () => {
    // Hard-coded constant to keep dictation UX behaviour pinned —
    // a sprint that changes this to 3s or 10s trips here and forces
    // an explicit UX decision.
    assert.match(SRC, /currentTime[^;]*-\s*5/);
  });

  it('emits av-audio-* events with bubbles + composed', () => {
    // bubbles + composed = events cross the shadow boundary so the
    // page-level dictation JS receives them.
    assert.match(SRC, /bubbles:\s*true,\s*composed:\s*true/);
    for (const ev of ['av-audio-play', 'av-audio-pause', 'av-audio-ended', 'av-audio-error']) {
      assert.match(SRC, new RegExp(`['"]${ev}['"]`), `missing event ${ev}`);
    }
  });

  it('refetches signed URL once on error when refetch-url attribute is present', () => {
    // First-error retry sentinel — Supabase signed URLs have a 1h TTL,
    // so we MUST attempt a single transparent refresh before surfacing
    // av-audio-error to the page. The retry-once latch (_refetched)
    // prevents an infinite loop if the refresh itself returns a bad URL.
    assert.match(SRC, /refetch-url/);
    assert.match(SRC, /_refetched\s*=\s*true/);
    assert.match(SRC, /_refreshSignedUrl/);
    // The payload must accept either audio_signed_url (router shape) or
    // signed_url / signedURL (Supabase SDK shape variants).
    assert.match(SRC, /audio_signed_url/);
  });

  it('reuses canonical design tokens — no hardcoded brand hex', () => {
    // Sprint 11.0 §1C: component rides existing token palette. A future
    // PR that inlines #0F766E (or any hex) into the component CSS
    // trips here. The button colours themselves are measured in a browser by
    // tests/e2e/audio_player_theme_contrast.spec.js.
    assert.match(SRC, /var\(--av-font-mono\)/);
    // Negative pin — no raw teal hex.
    assert.doesNotMatch(SRC, /#0F766E/i);
    assert.doesNotMatch(SRC, /#14B8A6/i);
  });

  it('exposes play() / pause() / reset() / getCurrentTime() public methods', () => {
    assert.match(SRC, /^\s*play\s*\(\s*\)\s*\{/m);
    assert.match(SRC, /^\s*pause\s*\(\s*\)\s*\{/m);
    assert.match(SRC, /^\s*reset\s*\(\s*\)\s*\{/m);
    assert.match(SRC, /^\s*getCurrentTime\s*\(\s*\)\s*\{/m);
    assert.match(SRC, /Number\.isFinite\(value\)\s*\?\s*value\s*:\s*null/);
  });

  it('Sprint 11.3 Bug 1 — icon swap uses setAttribute("hidden"), not IDL .hidden', () => {
    // The IDL `.hidden = true` setter on SVG elements is flaky in some
    // browsers; an explicit setAttribute/removeAttribute always reflects
    // to the CSS [hidden] rule. A regression that swaps this back to
    // `.hidden = true` trips here.
    assert.match(SRC, /_syncIcon\s*\(\s*\)/);
    assert.match(SRC, /setAttribute\(\s*['"]hidden['"]/);
    assert.match(SRC, /removeAttribute\(\s*['"]hidden['"]/);
    // The state attribute on the button is the testable handle for
    // browser-side assertions (page tests can read [data-state="playing"]).
    assert.match(SRC, /data-state['"]\s*,\s*['"]playing['"]/);
    assert.match(SRC, /data-state['"]\s*,\s*['"]paused['"]/);
  });

  it('Sprint 11.3 segment-mode — auto-pauses at segment-end', () => {
    // The timeupdate handler must check segment-end and pause when
    // currentTime crosses it. A refactor that drops the segment-mode
    // branch here trips this.
    assert.match(SRC, /_isSegmentMode/);
    assert.match(SRC, /currentTime\s*<\s*end\s*-\s*0\.01/);
    assert.match(SRC, /\.pause\(\)/);
  });

  it('Sprint 11.3 segment-mode — replay-segment rewinds to segment-start', () => {
    // In segment mode, the replay button MUST rewind to segment-start
    // (not -5s). The dictation UX depends on this for "play this
    // sentence from the top" behaviour.
    assert.match(SRC, /_isSegmentMode\(\)\s*\?\s*this\._segmentStart\(\)\s*:/);
  });

  it('Sprint 11.3 segment-mode — scrub is clamped to segment range', () => {
    // The scrub input handler must clamp user-supplied seek values
    // to [segment-start, segment-end] when in segment mode.
    assert.match(SRC, /if\s*\(\s*t\s*<\s*start\s*\)/);
    assert.match(SRC, /if\s*\(\s*t\s*>\s*end\s*\)/);
  });

  it('Sprint 11.3 segment-mode — auto-loop restarts after pause', () => {
    // Auto-loop = restart segment-start after a short delay when audio
    // reaches segment-end.
    assert.match(SRC, /auto-loop/);
    assert.match(SRC, /setTimeout/);
    assert.match(SRC, /_loopTimer/);
  });

  it('Sprint 11.3 segment-mode — time readout is segment-local', () => {
    // Inside segment mode, the time pill shows m:ss elapsed-from-start /
    // m:ss segment-span, not absolute audio.currentTime / audio.duration.
    assert.match(SRC, /_updateTimeReadout/);
    assert.match(SRC, /audio\.currentTime\s*\|\|\s*0\)\s*-\s*start/);
  });
});


describe('auto-loop: an absent attribute is OFF', () => {
  /**
   * Executes the component's real `_isAutoLoop` body against a stub element,
   * rather than matching a sentinel string. The bug this guards was invisible
   * to string matching: `(getAttribute('auto-loop') || '')` collapses ABSENT
   * (null) onto the same '' that a bare `auto-loop` produces, so looping was on
   * by default and `removeAttribute('auto-loop')` — which every caller reads as
   * "stop looping" — did nothing at all.
   */
  const body = SRC.split('_isAutoLoop() {')[1].split('\n  }')[0];
  const isAutoLoop = (attrs) => new Function(body).call({
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
  });

  it('absent → off (the whole point)', () => {
    assert.equal(isAutoLoop({}), false,
      'removeAttribute("auto-loop") must actually stop the loop');
  });

  it('bare present → on', () => {
    assert.equal(isAutoLoop({ 'auto-loop': '' }), true);
  });

  it('explicit truthy values → on', () => {
    assert.equal(isAutoLoop({ 'auto-loop': 'true' }), true);
    assert.equal(isAutoLoop({ 'auto-loop': 'TRUE' }), true);
    assert.equal(isAutoLoop({ 'auto-loop': '1' }), true);
  });

  it('explicit falsy values → off', () => {
    assert.equal(isAutoLoop({ 'auto-loop': 'false' }), false);
    assert.equal(isAutoLoop({ 'auto-loop': '0' }), false);
  });
});


describe('D-130 — <audio-player> signed-URL refresh behavior', () => {
  class StubElement extends EventTarget {
    constructor() {
      super();
      this._attrs = new Map();
      this.value = 0;
      this.min = 0;
      this.max = 0;
      this.textContent = '';
      this.dataset = {};
    }
    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    setAttribute(name, value) {
      const str = String(value);
      const old = this.getAttribute(name);
      this._attrs.set(name, str);
      if (typeof this.attributeChangedCallback === 'function') {
        this.attributeChangedCallback(name, old, str);
      }
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    removeAttribute(name) {
      const old = this.getAttribute(name);
      this._attrs.delete(name);
      if (typeof this.attributeChangedCallback === 'function') {
        this.attributeChangedCallback(name, old, null);
      }
    }
    attachShadow() {
      const els = new Map();
      const getEl = (id) => {
        if (!els.has(id)) els.set(id, new StubElement());
        return els.get(id);
      };
      this.shadowRoot = {
        innerHTML: '',
        getElementById: getEl,
        querySelectorAll: () => [],
      };
      return this.shadowRoot;
    }
  }

  class StubAudio extends EventTarget {
    constructor() {
      super();
      this.src = '';
      this.preload = '';
      this.currentTime = 0;
      this.duration = NaN;
      this.paused = true;
      this.ended = false;
      this.playbackRate = 1;
      this.loadCalls = 0;
      this.playCalls = 0;
      this.playError = null;
      latestAudio = this;
    }
    load() { this.loadCalls += 1; }
    play() {
      this.playCalls += 1;
      if (this.playError) return Promise.reject(this.playError);
      this.paused = false;
      return Promise.resolve();
    }
    pause() { this.paused = true; }
  }

  const prevGlobals = {};
  let AverAudioPlayer;
  let latestAudio = null;
  let mounted = [];

  async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  function createPlayer(attrs = {}) {
    const el = new AverAudioPlayer();
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    el.connectedCallback();
    mounted.push(el);
    return { el, audio: latestAudio };
  }

  before(async () => {
    for (const k of ['HTMLElement', 'customElements', 'Audio', 'window', 'fetch']) {
      prevGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    }
    const registry = new Map();
    globalThis.HTMLElement = StubElement;
    globalThis.customElements = {
      get: (tag) => registry.get(tag),
      define: (tag, cls) => registry.set(tag, cls),
    };
    globalThis.Audio = StubAudio;
    globalThis.window = {};
    globalThis.fetch = async () => { throw new Error('unexpected global fetch'); };
    ({ AverAudioPlayer } = await import('../public/js/components/audio-player.js'));
  });

  beforeEach(() => {
    latestAudio = null;
    mounted = [];
    globalThis.Audio = StubAudio;
    globalThis.window = {};
    globalThis.fetch = async () => { throw new Error('unexpected global fetch'); };
  });

  afterEach(() => {
    for (const el of mounted) el.disconnectedCallback();
    mounted = [];
  });

  after(() => {
    for (const [k, desc] of Object.entries(prevGlobals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  it('(a) accepts audio_url when audio_signed_url is absent, while preferring audio_signed_url first', async () => {
    globalThis.window.api = {
      getWith: async () => ({ audio_url: 'https://cdn.example/review-only.mp3' }),
    };
    const { audio: a1 } = createPlayer({
      src: 'https://cdn.example/expired-1.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-1/review',
    });
    a1.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    assert.equal(a1.src, 'https://cdn.example/review-only.mp3');

    globalThis.window.api = {
      getWith: async () => ({
        audio_signed_url: 'https://cdn.example/canonical.mp3',
        audio_url: 'https://cdn.example/review-secondary.mp3',
      }),
    };
    const { audio: a2 } = createPlayer({
      src: 'https://cdn.example/expired-2.mp3',
      'refetch-url': '/api/listening/content/c-1',
    });
    a2.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    assert.equal(a2.src, 'https://cdn.example/canonical.mp3');
  });

  it('(b) prefers window.api.getWith(url, undefined, { noRedirect: true }) over get/fetch', async () => {
    const calls = [];
    let legacyGetCalled = false;
    let rawFetchCalled = false;
    globalThis.window.api = {
      getWith: async (...args) => {
        calls.push(args);
        return { audio_url: 'https://cdn.example/refreshed.mp3' };
      },
      get: async () => {
        legacyGetCalled = true;
        return { audio_signed_url: 'https://cdn.example/wrong.mp3' };
      },
    };
    globalThis.fetch = async () => {
      rawFetchCalled = true;
      return { ok: true, json: async () => ({ audio_url: 'https://cdn.example/wrong-fetch.mp3' }) };
    };

    const { audio } = createPlayer({
      src: 'https://cdn.example/expired.mp3',
      'refetch-url': '/admin/listening/tests/t-9/preview',
    });
    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['/admin/listening/tests/t-9/preview', undefined, { noRedirect: true }]);
    assert.equal(legacyGetCalled, false);
    assert.equal(rawFetchCalled, false);
    assert.equal(audio.src, 'https://cdn.example/refreshed.mp3');
  });

  it('(c) emits av-audio-error on 401 without redirecting or falling back to fetch', async () => {
    let rawFetchCalled = false;
    let redirectAttempted = false;
    globalThis.window.location = {
      assign: () => { redirectAttempted = true; },
      replace: () => { redirectAttempted = true; },
    };
    globalThis.window.api = {
      getWith: async () => {
        const err = new Error('HTTP 401');
        err.status = 401;
        throw err;
      },
    };
    globalThis.fetch = async () => {
      rawFetchCalled = true;
      return { ok: true, json: async () => ({ audio_url: 'https://cdn.example/never.mp3' }) };
    };

    const { el, audio } = createPlayer({
      src: 'https://cdn.example/expired.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-401/review',
    });
    let errorEvents = 0;
    el.addEventListener('av-audio-error', () => { errorEvents += 1; });

    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    assert.equal(errorEvents, 1);
    assert.equal(redirectAttempted, false);
    assert.equal(rawFetchCalled, false);
  });

  it('(d) preserves currentTime and resumes playback when wasPlaying on loadedmetadata', async () => {
    globalThis.window.api = {
      getWith: async () => ({ audio_url: 'https://cdn.example/fresh-resume.mp3' }),
    };

    const { audio } = createPlayer({
      src: 'https://cdn.example/expired.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-resume/review',
    });
    audio.currentTime = 95;
    audio.paused = false;

    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    assert.equal(audio.src, 'https://cdn.example/fresh-resume.mp3');
    assert.equal(audio.playCalls, 0);

    audio.duration = 600;
    audio.currentTime = 0;
    audio.paused = true;
    audio.dispatchEvent(new Event('loadedmetadata'));
    await flushMicrotasks();

    assert.equal(audio.currentTime, 95);
    assert.equal(audio.playCalls, 1);

    // When paused before error, position restores without calling play().
    const { audio: pausedAudio } = createPlayer({
      src: 'https://cdn.example/expired-paused.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-paused/review',
    });
    pausedAudio.currentTime = 42;
    pausedAudio.paused = true;
    pausedAudio.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    pausedAudio.duration = 600;
    pausedAudio.currentTime = 0;
    pausedAudio.dispatchEvent(new Event('loadedmetadata'));
    await flushMicrotasks();
    assert.equal(pausedAudio.currentTime, 42);
    assert.equal(pausedAudio.playCalls, 0);
  });

  it('(e) clamps restored currentTime inside active [segment-start, segment-end]', async () => {
    globalThis.window.api = {
      getWith: async () => ({ audio_url: 'https://cdn.example/fresh-seg.mp3' }),
    };

    const { audio: below } = createPlayer({
      src: 'https://cdn.example/expired.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-seg/review',
      'segment-start': '80',
      'segment-end': '120',
    });
    below.currentTime = 20;
    below.paused = false;
    below.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    below.duration = 500;
    below.dispatchEvent(new Event('loadedmetadata'));
    assert.equal(below.currentTime, 80);

    const { audio: above } = createPlayer({
      src: 'https://cdn.example/expired.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-seg/review',
      'segment-start': '80',
      'segment-end': '120',
    });
    above.currentTime = 150;
    above.paused = false;
    above.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    above.duration = 500;
    above.dispatchEvent(new Event('loadedmetadata'));
    assert.equal(above.currentTime, 120);

    const { audio: inside } = createPlayer({
      src: 'https://cdn.example/expired.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-seg/review',
      'segment-start': '80',
      'segment-end': '120',
    });
    inside.currentTime = 95;
    inside.paused = false;
    inside.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    inside.duration = 500;
    inside.dispatchEvent(new Event('loadedmetadata'));
    assert.equal(inside.currentTime, 95);
  });

  it('(f) resets _refetched after playing succeeds so a subsequent expiry refreshes again', async () => {
    let seq = 0;
    globalThis.window.api = {
      getWith: async () => {
        seq += 1;
        return { audio_url: `https://cdn.example/fresh-${seq}.mp3` };
      },
    };

    const { el, audio } = createPlayer({
      src: 'https://cdn.example/expired-0.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-twice/review',
    });
    let errorEvents = 0;
    el.addEventListener('av-audio-error', () => { errorEvents += 1; });

    audio.currentTime = 50;
    audio.paused = false;
    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    assert.equal(seq, 1);
    assert.equal(audio.src, 'https://cdn.example/fresh-1.mp3');

    audio.dispatchEvent(new Event('loadedmetadata'));
    audio.dispatchEvent(new Event('playing'));

    audio.currentTime = 180;
    audio.paused = false;
    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    assert.equal(seq, 2);
    assert.equal(audio.src, 'https://cdn.example/fresh-2.mp3');
    assert.equal(errorEvents, 0);
  });

  it('(g) emits av-audio-error without retrying when the refreshed URL also errors before playing', async () => {
    let calls = 0;
    globalThis.window.api = {
      getWith: async () => {
        calls += 1;
        return { audio_url: `https://cdn.example/broken-${calls}.mp3` };
      },
    };

    const { el, audio } = createPlayer({
      src: 'https://cdn.example/expired-0.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-fail/review',
    });
    let errorEvents = 0;
    el.addEventListener('av-audio-error', () => { errorEvents += 1; });

    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    assert.equal(calls, 1);
    assert.equal(errorEvents, 0);

    // Even if metadata loaded, failing before `playing` must not trigger a 2nd refetch.
    audio.dispatchEvent(new Event('loadedmetadata'));
    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    assert.equal(calls, 1);
    assert.equal(errorEvents, 1);
  });

  it('(h) respects user seekTo() and pause() issued while signed-URL refresh is in flight', async () => {
    let resolveFetch1;
    let resolveFetch2;
    let callIdx = 0;
    globalThis.window.api = {
      getWith: () => new Promise((resolve) => {
        callIdx += 1;
        if (callIdx === 1) resolveFetch1 = resolve;
        else resolveFetch2 = resolve;
      }),
    };

    // Case 1: playing at 95s -> error -> user calls seekTo(210) then pause() before refresh resolves
    const { el: el1, audio: a1 } = createPlayer({
      src: 'https://cdn.example/expired-1.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-inflight-1/review',
    });
    a1.currentTime = 95;
    a1.paused = false;
    a1.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    el1.seekTo(210);
    el1.pause();
    const playCallsBeforeMetadata = a1.playCalls;

    resolveFetch1({ audio_url: 'https://cdn.example/fresh-1.mp3' });
    await flushMicrotasks();
    assert.equal(a1.src, 'https://cdn.example/fresh-1.mp3');

    a1.duration = 600;
    a1.currentTime = 0;
    a1.paused = true;
    a1.dispatchEvent(new Event('loadedmetadata'));
    await flushMicrotasks();

    assert.equal(a1.currentTime, 210);
    assert.equal(a1.playCalls, playCallsBeforeMetadata);

    // Case 2: paused at 40s -> error -> refresh resolves -> user calls seekTo(320) before loadedmetadata
    const { el: el2, audio: a2 } = createPlayer({
      src: 'https://cdn.example/expired-2.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-inflight-2/review',
    });
    a2.currentTime = 40;
    a2.paused = true;
    a2.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    resolveFetch2({ audio_url: 'https://cdn.example/fresh-2.mp3' });
    await flushMicrotasks();

    el2.seekTo(320);
    const playCallsBeforeMetadata2 = a2.playCalls;

    a2.duration = 600;
    a2.currentTime = 0;
    a2.paused = true;
    a2.dispatchEvent(new Event('loadedmetadata'));
    await flushMicrotasks();

    assert.equal(a2.currentTime, 320);
    assert.equal(a2.playCalls, playCallsBeforeMetadata2 + 1);

    // Case 3: paused at 40s -> error -> user calls play() while refresh is still awaiting -> resumes on loadedmetadata
    let resolveFetch3;
    globalThis.window.api = {
      getWith: () => new Promise((resolve) => { resolveFetch3 = resolve; }),
    };
    const { el: el3, audio: a3 } = createPlayer({
      src: 'https://cdn.example/expired-3.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-inflight-3/review',
    });
    a3.currentTime = 40;
    a3.paused = true;
    a3.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    el3.play();
    const playCallsBeforeMetadata3 = a3.playCalls;
    resolveFetch3({ audio_url: 'https://cdn.example/fresh-3.mp3' });
    await flushMicrotasks();
    a3.duration = 600;
    a3.currentTime = 0;
    a3.paused = true;
    a3.dispatchEvent(new Event('loadedmetadata'));
    await flushMicrotasks();
    assert.equal(a3.currentTime, 40);
    assert.equal(a3.playCalls, playCallsBeforeMetadata3 + 1);
  });

  it('(i) ignores stale fetch rejection when src changes mid-refresh', async () => {
    let rejectFirst;
    let resolveSecond;
    let callIdx = 0;
    globalThis.window.api = {
      getWith: () => new Promise((resolve, reject) => {
        callIdx += 1;
        if (callIdx === 1) rejectFirst = reject;
        else resolveSecond = resolve;
      }),
    };

    const { el, audio } = createPlayer({
      src: 'https://cdn.example/old-expired.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-stale-catch/review',
    });
    let errorEvents = 0;
    el.addEventListener('av-audio-error', () => { errorEvents += 1; });

    audio.currentTime = 55;
    audio.paused = false;
    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    // Host swaps src to another track which also starts refreshing
    el.setAttribute('src', 'https://cdn.example/new-expired.mp3');
    audio.currentTime = 12;
    audio.paused = false;
    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    assert.equal(callIdx, 2);

    // Stale first fetch rejects -> must NOT emit error or clobber new source's refresh
    rejectFirst(new Error('stale 500'));
    await flushMicrotasks();
    assert.equal(errorEvents, 0);

    resolveSecond({ audio_url: 'https://cdn.example/new-fresh.mp3' });
    await flushMicrotasks();
    assert.equal(audio.src, 'https://cdn.example/new-fresh.mp3');
    audio.duration = 400;
    audio.currentTime = 0;
    audio.paused = true;
    audio.dispatchEvent(new Event('loadedmetadata'));
    await flushMicrotasks();
    assert.equal(audio.currentTime, 12);
    assert.equal(errorEvents, 0);
  });

  it('(j) ignores repeated error events on expired src while refresh fetch is in flight', async () => {
    let resolveFetch;
    let calls = 0;
    globalThis.window.api = {
      getWith: () => {
        calls += 1;
        return new Promise((resolve) => { resolveFetch = resolve; });
      },
    };

    const { el, audio } = createPlayer({
      src: 'https://cdn.example/expired.mp3',
      'refetch-url': '/api/listening/tests/attempts/att-repeat-err/review',
    });
    let errorEvents = 0;
    el.addEventListener('av-audio-error', () => { errorEvents += 1; });

    audio.currentTime = 75;
    audio.paused = false;
    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();

    // User triggers seekTo while expired src is still attached, causing another error before fetch finishes
    el.seekTo(140);
    audio.dispatchEvent(new Event('error'));
    await flushMicrotasks();
    assert.equal(errorEvents, 0);
    assert.equal(calls, 1);

    resolveFetch({ audio_url: 'https://cdn.example/fresh-after-repeat.mp3' });
    await flushMicrotasks();
    assert.equal(audio.src, 'https://cdn.example/fresh-after-repeat.mp3');

    audio.duration = 500;
    audio.currentTime = 0;
    audio.paused = true;
    audio.dispatchEvent(new Event('loadedmetadata'));
    await flushMicrotasks();
    assert.equal(audio.currentTime, 140);
    assert.equal(errorEvents, 0);
  });
});
