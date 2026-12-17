/**
 * listening-player-durability.test.mjs — the shared mock-exam-hook + retired
 * HTML durability shells.
 *
 * LEGACYJS-0075 K-52f: listening-test-player.js retired; Next save durability,
 * retry/flush coordinator, and resume contracts live in
 * listening-test-native-controller.test.mjs and
 * tests/react/listening-test-room*.test.tsx.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOOK = readFileSync(join(__dirname, '..', 'public', 'js', 'mock-exam-hook.js'), 'utf8');
const HTML = readFileSync(join(__dirname, '..', 'pages', 'listening-test.html'), 'utf8');

describe('A1 — shared mock hook & retired HTML durability shells', () => {
  test('the mock embed auto-click prefers resume over start', () => {
    assert.match(HOOK, /getElementById\('ft-resume-btn'\)/);
    assert.match(HOOK, /var btn = onScreen\(resume\) \? resume : \(onScreen\(start\) \? start : null\)/);
  });

  test('audio rejoins the shared class clock, not the student start click', () => {
    assert.match(HOOK, /function sectionElapsedSeconds/);
    assert.match(HOOK, /total - left/);
    assert.match(HOOK, /st\.active_section !== section\) return null/);
  });

  test('retired HTML shell retains expected resume and unsaved affordance anchors', () => {
    assert.match(HTML, /id="ft-resume-btn"/);
    assert.match(HTML, /id="ft-resume-note"/);
    assert.match(HTML, /id="ft-unsaved-note"/);
    assert.match(HTML, /\.progress-square\.is-unsaved/);
    assert.match(HTML, /\.progress-square\.is-save-failed/);
    assert.doesNotMatch(HTML, /lưu tự động sau mỗi 2 giây/);
  });
});
