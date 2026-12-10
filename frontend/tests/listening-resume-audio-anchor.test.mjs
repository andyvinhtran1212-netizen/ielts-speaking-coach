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
