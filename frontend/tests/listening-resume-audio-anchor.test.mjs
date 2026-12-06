/**
 * listening-resume-audio-anchor.test.mjs — a resume must not give back time.
 *
 * A1 gave Listening a resume path. Two ways that can quietly hand a student
 * something the exam already spent (Codex review, PR #834):
 *
 *   · the remounted <audio> starts at 0, so a refreshed candidate replays audio
 *     they had already heard — in the same file that disables scrubbing to
 *     enforce the full-test single-shot contract;
 *   · "Bắt đầu test" / "Bắt đầu lại từ đầu" is still on screen inside a mock.
 *     That POST ABANDONS the answered attempt and mints a blank one, which
 *     attach_attempt() then refuses ("không thể thay bằng bài trống") — leaving
 *     the sitting bound to the abandoned attempt and the section unusable.
 *     Cancelling a sitting is the admin's "Huỷ lượt", not a button in the paper.
 *
 * Source-sentinels: both are timing/lifecycle properties of the live page.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(join(__dirname, '..', 'public', 'js', f), 'utf8');
const RD = read('reading-exam.js');

// LEGACYJS-0075 W5c: listening-test-player.js is deleted; Next audio-resume
// offset, practice free-replay, and mock auto-entry without a visible restart
// control live in listening-test-native-controller.test.mjs +
// tests/react/listening-w5c-behavior.test.tsx. Reading parity stays until W6.
describe('resume — restart is not a student action inside a mock', () => {
  test('Reading hides "Bắt đầu lại từ đầu" when resuming a mock', () => {
    assert.match(RD, /var inMock = !!\(window\.MockHook && MockHook\.active\(\)\);/);
    assert.match(RD, /startBtn\.hidden = hasResumable && inMock;/);
  });

  test('outside a mock Reading keeps its restart affordance', () => {
    // standalone practice may still start over — losing practice work is fine
    assert.match(RD, /\? 'Bắt đầu lại từ đầu'/);
  });
});
