/**
 * listening-mini-test.test.mjs — Listening MINI TEST mode.
 *
 * A mini = a listening full test with 1 section, flagged metadata.test_type='mini'.
 * It REUSES the full-test player (listening-test.html?id) + review AS-IS; only
 * the list page + the 4/40 → real-shape param + the admin toggle + the 2-way
 * filter are new. These sentinels pin that wiring.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...rel) => readFileSync(join(__dirname, '..', ...rel), 'utf8');

const MINI_HTML  = read('pages', 'listening-mini-test.html');
const PLAYER_HTML = read('pages', 'listening-test.html');
// LEGACYJS-0075 W5b+K-52f: listening-mini-test.js, listening-tests-list.js,
// listening-review.js, and listening-test-player.js are deleted; learner list,
// section_num=3 mini rendering, inline gap, XSS-safe markdown, and {letter,text}
// MCQ invariants live in tests/react/listening-{w5b-behavior,w5c-behavior,player-parity}.test.tsx.
const ADMIN_HTML = read('pages', 'admin', 'listening', 'import-fulltest.html');
const HUB_HTML   = read('pages', 'listening.html');


describe('Mini test — list page reuses the full-test player', () => {
  it('mini page loads listening-mini-test.js', () => {
    assert.match(MINI_HTML, /src="\/js\/listening-mini-test\.js"/);
  });
  it('hub Mini Test card points to the mini list page', () => {
    assert.match(HUB_HTML, /href="\/listening\/mini-test"/);
  });
});

describe('Mini test — learner library hierarchy', () => {
  it('shows progress totals and status filters on the mini-test shell', () => {
    for (const id of ['lt-summary', 'lt-total-count', 'lt-new-count', 'lt-done-count', 'lt-library']) {
      assert.match(MINI_HTML, new RegExp(`id="${id}"`));
    }
    assert.match(MINI_HTML, /data-filter="all"/);
    assert.match(MINI_HTML, /data-filter="new"/);
    assert.match(MINI_HTML, /data-filter="done"/);
  });
});


describe('Mini test — retired HTML shell param-ized denominator', () => {
  it('footer answered-count denominator is param-ized (data-total-q), not a static "/ 40 câu"', () => {
    assert.match(PLAYER_HTML, /id="ft-answered-foot"[\s\S]*?data-total-q/);
    assert.doesNotMatch(PLAYER_HTML, /id="ft-answered-foot"[^<]*<\/strong>\s*\/\s*40 câu/);
  });
});


describe('Mini test — admin import toggle', () => {
  it('import form has a Mini-test checkbox', () => {
    assert.match(ADMIN_HTML, /id="fi-mini"/);
  });
});
