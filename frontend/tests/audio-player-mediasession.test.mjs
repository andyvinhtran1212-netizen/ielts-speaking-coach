/**
 * D-120 (LISTEN-REVIEW-MEDIASESSION-1): behavioral Node tests for <audio-player>
 * navigator.mediaSession lock-screen controls (opt-in via `media-title`).
 */
import { beforeEach, describe, it } from 'node:test';
import { strict as assert } from 'node:assert';

function makeDomNode() {
  return {
    min: 0,
    max: 0,
    value: 0,
    textContent: '',
    dataset: {},
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
  };
}

class StubHTMLElement extends EventTarget {
  constructor() {
    super();
    this._attrs = new Map();
    this.shadowRoot = null;
  }

  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  setAttribute(name, value) {
    const old = this.getAttribute(name);
    this._attrs.set(name, String(value));
    this.attributeChangedCallback?.(name, old, String(value));
  }

  removeAttribute(name) {
    const old = this.getAttribute(name);
    this._attrs.delete(name);
    this.attributeChangedCallback?.(name, old, null);
  }

  hasAttribute(name) {
    return this._attrs.has(name);
  }

  attachShadow() {
    const nodes = new Map();
    const shadow = {
      innerHTML: '',
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, makeDomNode());
        return nodes.get(id);
      },
      querySelectorAll() {
        return [];
      },
    };
    this.shadowRoot = shadow;
    return shadow;
  }
}

class FakeAudio extends EventTarget {
  constructor() {
    super();
    this.src = '';
    this.preload = '';
    this.paused = true;
    this.ended = false;
    this.duration = 120;
    this.currentTime = 0;
    this.playbackRate = 1;
    this.pauseCalls = 0;
  }

  play() {
    this.paused = false;
    this.ended = false;
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  }

  pause() {
    this.pauseCalls += 1;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }

  load() {
    this.dispatchEvent(new Event('loadedmetadata'));
  }
}

const registry = new Map();
globalThis.HTMLElement = StubHTMLElement;
globalThis.Audio = FakeAudio;
globalThis.MediaMetadata = class MediaMetadata {
  constructor(init) {
    Object.assign(this, init);
  }
};
globalThis.customElements = {
  get: (name) => registry.get(name),
  define: (name, cls) => registry.set(name, cls),
};

function createMediaSession(onSetHandler) {
  const handlers = new Map();
  const positionCalls = [];
  const state = {
    metadata: null,
    playbackState: 'none',
    handlers,
    positionCalls,
    setActionHandler(action, fn) {
      onSetHandler?.(action, fn);
      if (fn === null) handlers.delete(action);
      else handlers.set(action, fn);
    },
    setPositionState(pos) {
      positionCalls.push(pos);
    },
  };
  return state;
}

let ms = createMediaSession();
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  get: () => ({ mediaSession: ms }),
});

const { AverAudioPlayer } = await import('../public/js/components/audio-player.js');

function mountPlayer(attrs = {}) {
  const player = new AverAudioPlayer();
  for (const [k, v] of Object.entries(attrs)) player.setAttribute(k, String(v));
  player.connectedCallback();
  return player;
}

describe('AverAudioPlayer MediaSession (D-120)', () => {
  beforeEach(() => {
    ms = createMediaSession();
  });

  it('(a) without media-title: play does not register metadata, handlers, or playbackState', async () => {
    const p1 = mountPlayer({ src: 'https://audio.test/a.mp3' });
    await p1.play();
    assert.equal(ms.metadata, null);
    assert.equal(ms.handlers.size, 0);
    assert.equal(ms.playbackState, 'none');
    assert.equal(ms.positionCalls.length, 0);

    const p2 = mountPlayer({ src: 'https://audio.test/b.mp3', 'media-title': '   ' });
    await p2.play();
    assert.equal(ms.metadata, null);
    assert.equal(ms.handlers.size, 0);
    p1.disconnectedCallback();
    p2.disconnectedCallback();
  });

  it('(b) with media-title: play sets metadata, 4 action handlers, playing state, and positionState', async () => {
    const p = mountPlayer({ src: 'https://audio.test/r1.mp3', 'media-title': 'Cam 21 Test 1' });
    await p.play();
    assert.equal(ms.metadata?.title, 'Cam 21 Test 1');
    assert.deepEqual([...ms.handlers.keys()].sort(), ['pause', 'play', 'seekbackward', 'seekforward']);
    assert.equal(ms.playbackState, 'playing');
    assert.equal(ms.positionCalls.length > 0, true);
    assert.deepEqual(ms.positionCalls.at(-1), { duration: 120, playbackRate: 1, position: 0 });
    p.disconnectedCallback();
  });

  it('(c) _seekBy via seekforward/seekbackward clamps to [segment-start, segment-end] without auto-playing', async () => {
    const p = mountPlayer({
      src: 'https://audio.test/r1.mp3',
      'media-title': 'Cam 21 Seg',
      'segment-start': '10',
      'segment-end': '25',
    });
    await p.play();
    p.pause();
    p.mediaElement.currentTime = 20;

    ms.handlers.get('seekforward')({ seekOffset: 10 });
    assert.equal(p.getCurrentTime(), 25);
    assert.equal(p.mediaElement.paused, true);

    p.mediaElement.currentTime = 14;
    ms.handlers.get('seekbackward')({ seekOffset: 10 });
    assert.equal(p.getCurrentTime(), 10);
    assert.equal(p.mediaElement.paused, true);
    p.disconnectedCallback();
  });

  it('(d) disconnect clears handlers BEFORE _audio becomes null, final pause & stale handlers do not throw', async () => {
    const events = [];
    let p;
    ms = createMediaSession((action, fn) => {
      if (fn === null) events.push(`clear:${action}:audioNonNull=${p?._audio !== null}`);
    });
    p = mountPlayer({ src: 'https://audio.test/r1.mp3', 'media-title': 'Disconnect Check' });
    await p.play();

    const capturedPlay = ms.handlers.get('play');
    const capturedPause = ms.handlers.get('pause');
    const capturedBack = ms.handlers.get('seekbackward');
    const capturedFwd = ms.handlers.get('seekforward');

    const origPause = p.mediaElement.pause.bind(p.mediaElement);
    p.mediaElement.pause = () => {
      events.push(`pause:audioNonNull=${p._audio !== null}`);
      origPause();
    };

    assert.doesNotThrow(() => p.disconnectedCallback());
    assert.equal(p._audio, null);
    assert.equal(ms.handlers.size, 0);
    assert.equal(ms.metadata, null);
    assert.equal(ms.playbackState, 'none');

    const clearIdx = events.findIndex((e) => e.startsWith('clear:'));
    const pauseIdx = events.findIndex((e) => e.startsWith('pause:'));
    assert.ok(clearIdx !== -1 && pauseIdx !== -1 && clearIdx < pauseIdx);
    for (const action of ['play', 'pause', 'seekbackward', 'seekforward']) {
      assert.equal(events.includes(`clear:${action}:audioNonNull=true`), true);
    }
    assert.equal(events.includes('pause:audioNonNull=true'), true);

    assert.doesNotThrow(() => {
      capturedPlay();
      capturedPause();
      capturedBack({ seekOffset: 10 });
      capturedFwd({ seekOffset: 10 });
    });
  });

  it('(e) ended sets playbackState to none', async () => {
    const p = mountPlayer({ src: 'https://audio.test/r1.mp3', 'media-title': 'Ended Check' });
    await p.play();
    assert.equal(ms.playbackState, 'playing');
    p.mediaElement.ended = true;
    p.mediaElement.paused = true;
    p.mediaElement.dispatchEvent(new Event('ended'));
    assert.equal(ms.playbackState, 'none');
    p.disconnectedCallback();
  });

  it('(f) pausing a player that is NOT the active session owner does not overwrite playbackState', async () => {
    const p1 = mountPlayer({ src: 'https://audio.test/1.mp3', 'media-title': 'Track 1' });
    const p2 = mountPlayer({ src: 'https://audio.test/2.mp3', 'media-title': 'Track 2' });
    const pNoTitle = mountPlayer({ src: 'https://audio.test/3.mp3' });

    await p1.play();
    assert.equal(ms.metadata?.title, 'Track 1');
    await p2.play();
    assert.equal(ms.metadata?.title, 'Track 2');
    assert.equal(ms.playbackState, 'playing');

    p1.pause();
    assert.equal(ms.playbackState, 'playing');

    p1.disconnectedCallback();
    p2.disconnectedCallback();
    pNoTitle.disconnectedCallback();
  });

  it('removing media-title while active and playing a non-title player clear stale metadata and handlers', async () => {
    const p1 = mountPlayer({ src: 'https://audio.test/1.mp3', 'media-title': 'Active Review' });
    await p1.play();
    assert.equal(ms.metadata?.title, 'Active Review');
    p1.removeAttribute('media-title');
    assert.equal(ms.metadata, null);
    assert.equal(ms.handlers.size, 0);
    assert.equal(ms.playbackState, 'none');

    p1.setAttribute('media-title', 'Reclaimed');
    await p1.play();
    assert.equal(ms.metadata?.title, 'Reclaimed');
    const pNoTitle = mountPlayer({ src: 'https://audio.test/plain.mp3' });
    await pNoTitle.play();
    assert.equal(ms.metadata, null);
    assert.equal(ms.handlers.size, 0);
    assert.equal(ms.playbackState, 'none');

    p1.disconnectedCallback();
    pNoTitle.disconnectedCallback();
  });

  it('(g) setPositionState skips cleanly without throwing when duration is NaN', async () => {
    const p = mountPlayer({ src: 'https://audio.test/r1.mp3', 'media-title': 'NaN Duration' });
    p.mediaElement.duration = Number.NaN;
    await assert.doesNotReject(async () => {
      await p.play();
      p._syncMediaPositionState();
    });
    assert.equal(ms.positionCalls.length, 0);
    p.disconnectedCallback();
  });

  it('(h) MediaSession seek during deferred signed-URL refresh updates _pendingRefresh.targetTime without changing wantPlay', async () => {
    const prevFetch = globalThis.fetch;
    let resolveFetch;
    globalThis.fetch = () => new Promise((resolve) => {
      resolveFetch = resolve;
    });

    const p = mountPlayer({
      src: 'https://audio.test/expired.mp3',
      'refetch-url': '/api/listening/review/refresh',
      'media-title': 'Refresh Seek Check',
    });
    // Simulate real browser behavior where load() resets currentTime to 0 before loadedmetadata fires.
    p.mediaElement.load = () => {
      p.mediaElement.currentTime = 0;
    };

    try {
      await p.play();
      p.mediaElement.currentTime = 40;
      p.pause();

      p.mediaElement.dispatchEvent(new Event('error'));
      assert.ok(p._pendingRefresh);
      assert.equal(p._pendingRefresh.targetTime, 40);
      assert.equal(p._pendingRefresh.wantPlay, false);

      ms.handlers.get('seekforward')({ seekOffset: 10 });
      assert.equal(p._pendingRefresh.targetTime, 50);
      assert.equal(p._pendingRefresh.wantPlay, false);

      resolveFetch({
        ok: true,
        status: 200,
        json: async () => ({ audio_signed_url: 'https://audio.test/fresh.mp3' }),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert.equal(p.mediaElement.src, 'https://audio.test/fresh.mp3');
      // Even after _applySrc resets currentTime to 0 before loadedmetadata, seekbackward uses pending targetTime.
      assert.equal(p.getCurrentTime(), 0);
      ms.handlers.get('seekbackward')({ seekOffset: 5 });
      assert.equal(p._pendingRefresh.targetTime, 45);
      assert.equal(p._pendingRefresh.wantPlay, false);

      p.mediaElement.dispatchEvent(new Event('loadedmetadata'));
      assert.equal(p.getCurrentTime(), 45);
      assert.equal(p.mediaElement.paused, true);
      assert.equal(p._pendingRefresh, null);
    } finally {
      globalThis.fetch = prevFetch;
      p.disconnectedCallback();
    }
  });
});
