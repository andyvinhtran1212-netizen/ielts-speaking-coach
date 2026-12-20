import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MIC_CHECK_MIN_VOICED_MS,
  SILENCE_MS,
  SILENCE_RMS,
  analyserRmsLevel,
  isSilentTake,
} from '../lib/recording-levels.mjs';

describe('D-190 recording-levels', () => {
  test('preserves SILENCE_RMS=0.02 and SILENCE_MS=3000', () => {
    assert.equal(SILENCE_RMS, 0.02);
    assert.equal(SILENCE_MS, 3000);
    assert.equal(MIC_CHECK_MIN_VOICED_MS, 500);
  });

  test('analyserRmsLevel matches practice.js byte RMS and returns null without analyser', () => {
    assert.equal(analyserRmsLevel(null), null);
    const silentAnalyser = {
      fftSize: 8,
      getByteTimeDomainData(buf) {
        buf.fill(128);
      },
    };
    assert.equal(analyserRmsLevel(silentAnalyser), 0);

    const activeAnalyser = {
      fftSize: 4,
      getByteTimeDomainData(buf) {
        buf.fill(160); // |160 - 128| / 128 = 0.25
      },
    };
    assert.equal(analyserRmsLevel(activeAnalyser), 0.25);
  });

  test('isSilentTake distinguishes single spike, ~1s speech, and unmeasured frames', () => {
    // 1 voiced frame (click/pop) is under 0.5s -> silent
    assert.equal(isSilentTake([{ level: 0.2, durationMs: 50 }]), 'silent');
    // ~1 second of voiced frames -> audible
    const oneSecondVoiced = Array.from({ length: 20 }, () => ({ level: 0.1, durationMs: 50 }));
    assert.equal(isSilentTake(oneSecondVoiced), 'audible');
    // No measured frames / null analyser -> never concludes silent
    assert.equal(isSilentTake([]), 'unmeasured');
    assert.equal(isSilentTake([{ level: null, durationMs: 50 }]), 'unmeasured');
  });
});
