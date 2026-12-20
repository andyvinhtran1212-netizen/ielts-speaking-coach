import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { pickSpeakingRecorderMime } from '../lib/speaking-recorder-controller.mjs';
import { createPronunciation } from '../public/js/course-pronunciation.js';
import { pickRecorderMime } from '../public/js/recorder-mime.js';

const SAFARI_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Mobile/15E148 Safari/604.1';
const CHROME_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/139.0.0.0 Mobile/15E148 Safari/604.1';
const FIREFOX_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/142.0 Mobile/15E148 Safari/605.1.15';
const SAFARI_26_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Safari/605.1.15';
const IPAD_DESKTOP_MODE =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Safari/605.1.15';
const CHROME_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const EDGE_WIN =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36 Edg/148.0.0.0';
const FIREFOX_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0';

function fakeRecorderWith(supportedTypes, { throwOn = [] } = {}) {
  const allowed = new Set(supportedTypes);
  const throwing = new Set(throwOn);
  return {
    isTypeSupported(mime) {
      if (throwing.has(mime)) {
        throw new Error(`unsupported probe: ${mime}`);
      }
      return allowed.has(mime);
    },
  };
}

describe('pickRecorderMime (COURSE-PRON-MIME-LANE-1 / D-230)', () => {
  const allSupported = fakeRecorderWith([
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ]);

  test('picks audio/mp4 for iPhone Safari, Chrome iOS, Safari 26 Mac, and iPad desktop mode', () => {
    for (const ua of [SAFARI_IOS, CHROME_IOS, FIREFOX_IOS, SAFARI_26_MAC, IPAD_DESKTOP_MODE]) {
      assert.equal(pickRecorderMime(allSupported, ua), 'audio/mp4', ua);
    }
  });

  test('picks audio/webm;codecs=opus for Chromium / Firefox desktop engines', () => {
    for (const ua of [CHROME_DESKTOP, EDGE_WIN, FIREFOX_MAC]) {
      assert.equal(pickRecorderMime(allSupported, ua), 'audio/webm;codecs=opus', ua);
    }
  });

  test('falls back to audio/webm on iPhone when fake MediaRecorder only accepts audio/webm', () => {
    const webmOnly = fakeRecorderWith(['audio/webm']);
    assert.equal(pickRecorderMime(webmOnly, SAFARI_IOS), 'audio/webm');
  });

  test('falls back to audio/ogg;codecs=opus when fake MediaRecorder only accepts ogg', () => {
    const oggOnly = fakeRecorderWith(['audio/ogg;codecs=opus']);
    assert.equal(pickRecorderMime(oggOnly, SAFARI_IOS), 'audio/ogg;codecs=opus');
    assert.equal(pickRecorderMime(oggOnly, CHROME_DESKTOP), 'audio/ogg;codecs=opus');
  });

  test('skips candidates whose isTypeSupported throws and returns next supported MIME', () => {
    const throwsOnPrimary = fakeRecorderWith(
      ['audio/webm;codecs=opus', 'audio/mp4'],
      { throwOn: ['audio/mp4'] },
    );
    assert.equal(pickRecorderMime(throwsOnPrimary, SAFARI_IOS), 'audio/webm;codecs=opus');

    const throwsOnChromiumPrimary = fakeRecorderWith(
      ['audio/webm', 'audio/webm;codecs=opus'],
      { throwOn: ['audio/webm;codecs=opus'] },
    );
    assert.equal(pickRecorderMime(throwsOnChromiumPrimary, CHROME_DESKTOP), 'audio/webm');
  });

  test('returns empty string when MediaRecorder or isTypeSupported is unavailable or no MIME matches', () => {
    assert.equal(pickRecorderMime(null, SAFARI_IOS), '');
    assert.equal(pickRecorderMime({}, CHROME_DESKTOP), '');
    assert.equal(pickRecorderMime(fakeRecorderWith([]), SAFARI_IOS), '');
  });

  test('matches pickSpeakingRecorderMime in lock-step across UAs and MediaRecorder capabilities', () => {
    const uas = [
      '',
      SAFARI_IOS,
      CHROME_IOS,
      FIREFOX_IOS,
      SAFARI_26_MAC,
      IPAD_DESKTOP_MODE,
      CHROME_DESKTOP,
      EDGE_WIN,
      FIREFOX_MAC,
    ];
    const recorders = [
      null,
      {},
      allSupported,
      fakeRecorderWith(['audio/webm']),
      fakeRecorderWith(['audio/ogg;codecs=opus']),
      fakeRecorderWith(['audio/mp4']),
      fakeRecorderWith(['audio/webm;codecs=opus', 'audio/webm'], { throwOn: ['audio/mp4'] }),
      fakeRecorderWith(['audio/mp4'], { throwOn: ['audio/webm;codecs=opus', 'audio/webm'] }),
      fakeRecorderWith([]),
    ];

    for (const ua of uas) {
      for (const ctor of recorders) {
        assert.equal(
          pickRecorderMime(ctor, ua),
          pickSpeakingRecorderMime(ctor, ua),
          `mismatch for ua=${ua}`,
        );
      }
    }
  });
});

describe('createPronunciation recorderOptions wiring', () => {
  test('constructs MediaRecorder with audio/mp4 on iPhone Safari, webm;opus on Chrome, and undefined when none supported, uploading .m4a on Safari', async () => {
    const exercise = {
      id: 'set-mime',
      bank_id: 'bank-mime',
      title: 'Mime Lane Test',
      playback_rates: [0.85, 1],
      sentences: [
        { id: 'S1', order: 1, text: 'Hello.', audio_url: 'https://audio/1.mp3' },
      ],
    };

    const cases = [
      { ua: SAFARI_IOS, supported: ['audio/webm;codecs=opus', 'audio/mp4'], expectedOpts: { mimeType: 'audio/mp4' }, expectedExt: 'S1.m4a' },
      { ua: CHROME_DESKTOP, supported: ['audio/webm;codecs=opus', 'audio/mp4'], expectedOpts: { mimeType: 'audio/webm;codecs=opus' }, expectedExt: 'S1.webm' },
      { ua: SAFARI_IOS, supported: [], expectedOpts: undefined, expectedExt: 'S1.webm' },
    ];

    for (const c of cases) {
      const recordedOptions = [];
      let uploadedFilename = '';

      class FakeMediaRecorder {
        static isTypeSupported(type) {
          return c.supported.includes(type);
        }
        constructor(_stream, options) {
          recordedOptions.push(options);
          this.mimeType = options?.mimeType || '';
          this.state = 'inactive';
          this.listeners = new Map();
        }
        addEventListener(type, fn) {
          this.listeners.set(type, fn);
        }
        start() {
          this.state = 'recording';
        }
        stop() {
          this.state = 'inactive';
          const mime = this.mimeType || 'audio/webm';
          this.listeners.get('dataavailable')?.({ data: new Blob(['audio-bytes'], { type: mime }) });
          this.listeners.get('stop')?.();
        }
      }

      globalThis.window = {
        indexedDB: null,
        crypto: { randomUUID: () => '11111111-1111-4111-8111-111111111111' },
        MediaRecorder: FakeMediaRecorder,
        URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
      };
      globalThis.URL = globalThis.window.URL;
      globalThis.document = { getElementById: () => null };
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: {
          userAgent: c.ua,
          mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
        },
      });
      globalThis.MediaRecorder = FakeMediaRecorder;

      const values = new Map();
      const draftStore = {
        async get(k) { return values.has(k) ? values.get(k) : null; },
        async put(k, v) { values.set(k, v); },
        async delete(keys) { keys.forEach((k) => values.delete(k)); },
      };

      const api = {
        get: async () => ({ exercise, latest_attempt: null }),
        upload: async (_path, form) => {
          const files = form.getAll('recordings');
          uploadedFilename = files[0]?.name || '';
          return { status: 'completed', client_id: form.get('client_id'), results: { sentences: [] } };
        },
      };

      const pronunciation = createPronunciation({ api, userId: 'u-mime', draftStore });
      assert.equal(await pronunciation.load('bank-mime'), true);
      assert.equal(await pronunciation.toggleRecording(), true);
      assert.deepEqual(recordedOptions, [c.expectedOpts]);

      await pronunciation.stopRecording();
      assert.equal(await pronunciation.submit(), true);
      assert.equal(uploadedFilename, c.expectedExt);
    }
  });
});
