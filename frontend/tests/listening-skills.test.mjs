/**
 * frontend/tests/listening-skills.test.mjs
 *
 * Pin the Listening "Luyện kĩ năng" (Skills Practice) page + controller.
 * Sentinel-string match against static page + JS source — same approach as
 * listening-tests-list.test.mjs. Catches:
 *   - chrome active="listening" regressing
 *   - the drill list endpoint (?test_type=drill) being changed
 *   - the per-drill CTA href (must reuse listening-test.html?id=)
 *   - the 11-type catalogue / grouping contract
 *   - the "Sắp có" (coming-soon) affordance disappearing
 *   - the nav card on listening.html regressing
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HTML = readFileSync(join(__dirname, '..', 'pages', 'listening-skills.html'), 'utf8');
// LEGACYJS-0075 W5b: listening-skills.js is deleted; controller behavior
// (?test_type=drill, 11-type SKILLS + "Sắp có", submitted-attempt filters,
// dictation links) lives in tests/react/listening-w5b-behavior.test.tsx +
// verify-listening-skills-flow.mjs.
const LISTENING_HTML = readFileSync(join(__dirname, '..', 'pages', 'listening.html'), 'utf8');


describe('Skills Practice — page contract', () => {
  it('mounts <aver-chrome active="listening">', () => {
    assert.match(HTML, /<aver-chrome\s+active=["']listening["']\s*>\s*<\/aver-chrome>/);
  });

  it('declares loading + empty + error + groups states', () => {
    assert.match(HTML, /id="state-loading"/);
    assert.match(HTML, /id="state-empty"/);
    assert.match(HTML, /id="state-error"/);
    assert.match(HTML, /id="ls-groups"/);
    assert.match(HTML, /id="ls-library"/);
    assert.match(HTML, /id="ls-skill-nav"/);
    assert.match(HTML, /id="ls-summary"/);
  });

  it('loads the skills controller module', () => {
    assert.match(HTML, /\/js\/listening-skills\.js/);
  });

  it('back-link points at /pages/listening.html', () => {
    assert.match(HTML, /href=["']\/listening["']/);
  });

  it('uses canonical design tokens (no raw hex literals)', () => {
    const hex = HTML.match(/#[0-9a-fA-F]{3,6}/g) || [];
    assert.equal(hex.length, 0, `unexpected hex literals: ${hex.join(', ')}`);
  });

  it('ships status filter controls', () => {
    assert.match(HTML, /data-status-filter="new"/);
    assert.match(HTML, /data-status-filter="done"/);
  });
});


describe('Skills Practice — nav card on listening.html', () => {
  it('adds a mode-card linking to listening-skills.html', () => {
    assert.match(LISTENING_HTML, /href=["']\/listening\/skills["']/);
    assert.match(LISTENING_HTML, /Luyện kĩ năng/);
  });
});
