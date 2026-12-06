/**
 * listening-player-durability.test.mjs — legacy MockHook + HTML pins kept for
 * shared mock-exam-hook.js (W6) and retired shell HTML.
 * LEGACYJS-0075 W5c: listening-test-player.js retired; Next save retry, FIFO
 * queue, drain/flush, and submit safety invariants live in
 * listening-test-native-controller.test.mjs + tests/react/listening-test-room*.test.tsx.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOOK = readFileSync(join(__dirname, '..', 'public', 'js', 'mock-exam-hook.js'), 'utf8');
const HTML = readFileSync(join(__dirname, '..', 'pages', 'listening-test.html'), 'utf8');

describe('A1 — shared MockHook & shell markup durability pins', () => {
  test('the mock embed auto-click prefers resume over start', () => {
    assert.match(HOOK, /getElementById\('ft-resume-btn'\)/);
    assert.match(HOOK, /var btn = onScreen\(resume\) \? resume : \(onScreen\(start\) \? start : null\)/);
  });

  test('audio clock helper reads the section timer when active', () => {
    assert.match(HOOK, /function sectionElapsedSeconds/);
    assert.match(HOOK, /total - left/);
    assert.match(HOOK, /st\.active_section !== section\) return null/);
  });

  test('resume UI and unsaved indicators stay wired in legacy HTML shell', () => {
    assert.match(HTML, /id="ft-resume-btn"/);
    assert.match(HTML, /id="ft-resume-note"/);
    assert.match(HTML, /id="ft-unsaved-note"/);
    assert.match(HTML, /\.progress-square\.is-unsaved/);
    assert.match(HTML, /\.progress-square\.is-save-failed/);
    assert.doesNotMatch(HTML, /lưu tự động sau mỗi 2 giây/);
  });
});
