/**
 * listening-resume-audio-anchor.test.mjs — a resume must not give back time.
 *
 * LEGACYJS-0075 K-52f: listening-test-player.js retired; Next Listening audio
 * resume anchor and mock restart-button guard live in
 * listening-test-native-controller.test.mjs (`listeningResumeOffsetSeconds`)
 * and tests/react/listening-player-parity.test.tsx (`MockHook.sectionElapsedSeconds`
 * + no Start button under `mock_embed=1`). Kept here: Reading reading-exam.js
 * contracts.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mockAudioStartSeconds } from '../lib/listening-test-controller.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(join(__dirname, '..', 'public', 'js', f), 'utf8');
const RD = read('reading-exam.js');

describe('resume — restart is not a student action inside a mock', () => {
  test('Reading hides "Bắt đầu lại từ đầu" when resuming a mock', () => {
    assert.match(RD, /var inMock = !!\(window\.MockHook && MockHook\.active\(\)\);/);
    assert.match(RD, /startBtn\.hidden = hasResumable && inMock;/);
  });

  test('outside a mock Reading restart affordance is untouched', () => {
    assert.match(RD, /\? 'Bắt đầu lại từ đầu'/);
  });
});

test('a mock sitting starts the recording at 0 for the first 30 seconds of the section, then follows the class', () => {
  assert.deepEqual([0, 9, 30, 31, 200, null].map(mockAudioStartSeconds), [0, 0, 0, 31, 200, null]);
});
