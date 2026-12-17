/**
 * frontend/tests/listening-test-player.test.mjs
 *
 * LEGACYJS-0075 K-52f: listening-test-player.js retired; Next owns
 * /listening/test/session (`listening-test-session.tsx`,
 * `listening-test-room.tsx`, `lib/listening-test-controller.mjs`), covered by
 * listening-test-native-controller.test.mjs and
 * tests/react/listening-{nothing-saved-alarm,player-parity,keep-change,test-room*}.test.tsx.
 * Kept here: retired HTML shell guards, shared `ielts-test-paper.css` rules,
 * backend `strip_map_description`, and `listening-segment-templates.json` fixture shape.
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { readListeningRouterSource } from './fixtures/listening-router-source.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HTML_PATH = join(__dirname, '..', 'pages', 'listening-test.html');
const CSS_PATH  = join(__dirname, '..', 'css', 'ielts-test-paper.css');
const HTML = readFileSync(HTML_PATH, 'utf8');
const CSS  = readFileSync(CSS_PATH, 'utf8');

describe('Sprint 13.5 — retired player HTML page shell', () => {
  it('mounts <aver-chrome active="listening">', () => {
    assert.match(HTML, /<aver-chrome\s+active=["']listening["']\s*>\s*<\/aver-chrome>/);
  });

  it('declares the three primary view sections (prestart / player / result)', () => {
    assert.match(HTML, /id="ft-prestart"/);
    assert.match(HTML, /id="ft-player"/);
    assert.match(HTML, /id="ft-result"/);
  });

  it('renders pre-start rules including the no-seek rule', () => {
    assert.match(HTML, /không tua lại/i);
    assert.match(HTML, /id="btn-start"/);
    assert.match(HTML, /id="ft-prestart-audio-rule"/);
    assert.match(HTML, /id="ft-prestart-control-rule"/);
  });

  it('exposes audio controls but NO seek input or speed buttons (Cambridge constraint)', () => {
    assert.match(HTML, /id="btn-playpause"/);
    assert.match(HTML, /▶ Play/);
    assert.match(HTML, /id="ft-volume"/);
    assert.match(HTML, /type="range"[^>]+id="ft-volume"/);
    const seekRange = /<input[^>]*type=["']range["'][^>]*(?:seek|currentTime|progress)/i;
    assert.ok(!seekRange.test(HTML), 'audio seek input must not be present');
    assert.ok(!/ft-speed-btn/.test(HTML));
    assert.ok(!/ft-speed-group/.test(HTML));
    assert.ok(!/data-speed=/.test(HTML));
    assert.ok(!/\.ft-speed-btn\s*\{/.test(HTML));
    assert.ok(!/\.ft-speed-group\s*\{/.test(HTML));
  });

  it('renders progress text, submit button, and all result-panel slots', () => {
    assert.match(HTML, /Đã trả lời/);
    assert.match(HTML, /id="ft-answered"/);
    assert.match(HTML, /id="btn-submit"/);
    assert.match(HTML, /id="res-score"/);
    assert.match(HTML, /id="res-band"/);
    assert.match(HTML, /id="res-pct"/);
    assert.match(HTML, /id="res-sections"/);
    assert.match(HTML, /id="res-trap"/);
    assert.match(HTML, /id="res-per-q"/);
    assert.match(HTML, /class="ft-result-actions"/);
    assert.match(HTML, /BƯỚC TIẾP THEO/);
    assert.match(HTML, /id="res-chuabai"/);
  });

  it('uses canonical tokens — no unexpected hex literals', () => {
    assert.match(HTML, /var\(--av-brand-teal-700\)/);
    const hex = HTML.match(/#[0-9a-fA-F]{3,6}/g) || [];
    const allowed = new Set(['#FEF2F2', '#991B1B', '#FECACA', '#DC2626']);
    for (const h of hex) {
      assert.ok(allowed.has(h), `unexpected hex literal ${h} in listening-test.html`);
    }
  });

  it('loads expected CSS sheets and flow label host', () => {
    assert.match(HTML, /\/css\/listening-test-ui\.css/);
    assert.match(HTML, /\/css\/ielts-test-paper\.css/);
    assert.match(HTML, /id="ft-kind"/);
  });
});

describe('Sprint 13.5.2 — IELTS-authentic CSS hookup', () => {
  it('CSS sheet declares the Cambridge accent + serif tokens', () => {
    assert.match(CSS, /--ielts-paper-accent:\s*#1e3a5f/);
    assert.match(CSS, /--ielts-paper-serif:\s*Georgia/);
  });

  it('CSS sheet defines circled question number + dotted gap input', () => {
    assert.match(CSS, /\.ielts-question-num[\s\S]+?border-radius:\s*50%/);
    assert.match(CSS, /\.ielts-gap-input[\s\S]+?border-bottom:\s*1\.5px\s+dotted/);
  });

  it('CSS sheet overrides the IELTS palette under [data-theme="dark"] and mobile breakpoint', () => {
    assert.match(CSS, /\[data-theme="dark"\][\s\S]+?--ielts-paper-bg:\s*#1a1a1a/);
    assert.match(CSS, /@media\s*\(max-width:\s*768px\)/);
    assert.match(CSS, /\[data-theme="dark"\]\s+\.ielts-tabs\b/);
    assert.match(CSS, /\[data-theme="dark"\]\s+\.ielts-progress-tracker\b/);
  });
});

describe('Sprint 13.5.7 + 13.5.8 — progress tracker, MCQ, and plan-label CSS + backend guard', () => {
  it('tracker constrains itself with box-sizing + max-width 100%', () => {
    assert.match(CSS, /\.ielts-progress-tracker\s*\{[\s\S]+?max-width:\s*100%[\s\S]+?box-sizing:\s*border-box/);
  });

  it('progress bar uses 20-col × 2-row grid, ≥28px rows, 4px gap, 800px cap', () => {
    const m = /\.ielts-progress-bar\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m, '.ielts-progress-bar rule not found');
    assert.match(m[1], /grid-template-columns:\s*repeat\(20,\s*minmax\(24px,\s*1fr\)\)/);
    assert.ok(!/repeat\(40,/.test(m[1]), 'Sprint 13.5.7 single-row 40-col layout must be gone');
    assert.match(m[1], /grid-auto-rows:\s*minmax\(28px,\s*auto\)/);
    assert.match(m[1], /gap:\s*4px/);
    assert.match(m[1], /max-width:\s*800px/);
    assert.match(m[1], /margin:\s*0\s+auto/);
  });

  it('mobile grids and submit button rules hold', () => {
    assert.match(CSS, /@media\s*\(\s*max-width:\s*768px\s*\)[\s\S]+?grid-template-columns:\s*repeat\(10,\s*minmax\(28px,\s*1fr\)\)/);
    assert.match(CSS, /@media\s*\(\s*max-width:\s*768px\s*\)[\s\S]+?\.progress-square\s*\{\s*min-height:\s*24px/);
    assert.match(CSS, /@media\s*\(\s*max-width:\s*480px\s*\)[\s\S]+?\.ielts-progress-bar\s*\{[\s\S]+?grid-template-columns:\s*repeat\(5,\s*1fr\)/);
    const btn = /\.btn-submit-final\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(btn, '.btn-submit-final rule not found');
    assert.match(btn[1], /min-width:\s*100px/);
    assert.match(btn[1], /white-space:\s*nowrap/);
    assert.match(btn[1], /flex-shrink:\s*0/);
    const sum = /\.ielts-progress-summary\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(sum);
    assert.match(sum[1], /flex-wrap:\s*wrap/);
    assert.match(sum[1], /gap:\s*var\(--av-space-3\)/);
  });

  it('MCQ option layout, dark mode, and plan-no-image notice CSS hold', () => {
    const opts = /\.ielts-mcq-options\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(opts, '.ielts-mcq-options rule not found');
    assert.match(opts[1], /padding-left:\s*var\(--av-space-4\)/);
    assert.ok(!/padding-left:\s*var\(--av-space-6\)/.test(opts[1]));
    assert.match(opts[1], /flex-direction:\s*column/);
    assert.match(opts[1], /gap:\s*4px/);

    const opt = /\.ielts-mcq-option\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(opt);
    assert.match(opt[1], /display:\s*flex/);
    assert.match(opt[1], /align-items:\s*baseline/);
    assert.match(opt[1], /gap:\s*8px/);
    assert.ok(!/gap:\s*var\(--av-space-2\)/.test(opt[1]));

    const text = /\.ielts-mcq-option-text\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(text);
    assert.match(text[1], /flex:\s*1/);
    assert.match(text[1], /min-width:\s*0/);

    const strong = /\.ielts-mcq-option\s+strong\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(strong);
    assert.match(strong[1], /color:\s*var\(--ielts-paper-accent\)/);
    assert.match(strong[1], /flex-shrink:\s*0/);

    const radio = /\.ielts-mcq-option\s+input\[type="radio"\]\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(radio);
    assert.match(radio[1], /flex-shrink:\s*0/);
    assert.match(radio[1], /width:\s*16px/);
    assert.match(radio[1], /height:\s*16px/);
    assert.match(radio[1], /margin:\s*0\b/);

    assert.match(CSS, /\.ielts-mcq-option:hover\s*\{[\s\S]+?background:\s*var\(--ielts-paper-surface-alt\)/);
    assert.match(CSS, /\.ielts-map-rendered[\s\S]+?max-height:\s*480px/);
    assert.match(CSS, /\[data-theme="dark"\]\s+\.ielts-progress-tracker\b/);
    assert.match(CSS, /\[data-theme="dark"\]\s+\.btn-submit-final\b/);
    assert.match(CSS, /\[data-theme="dark"\]\s+\.ielts-plan-no-image\b/);

    const notice = /\.ielts-plan-no-image\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(notice, '.ielts-plan-no-image rule not found');
    assert.match(notice[1], /background:\s*#fef9e7/);
    assert.match(notice[1], /border:\s*1px\s+solid\s+#f5d564/);
  });

  it('backend student endpoint strips map_description (defense-in-depth)', () => {
    const PY = readListeningRouterSource();
    assert.match(PY, /payload\.pop\(["']map_description["'],\s*None\)/);
    assert.match(PY, /metadata"?\]\.pop\(["']map_description["'],\s*None\)/);
  });
});

describe('listening-parser-render — segment fixture shape', () => {
  const fixture = JSON.parse(readFileSync(
    join(__dirname, 'fixtures', 'listening-segment-templates.json'), 'utf8'));

  it('the fixture actually exercises mixed table arrays and form segments', () => {
    const rows = fixture.table.template.rows.flat();
    assert.ok(rows.some((c) => Array.isArray(c)), 'cần ô dạng mảng');
    assert.ok(rows.some((c) => c && !Array.isArray(c) && c.q_num != null),
      'cần giữ ô dạng phẳng cũ');
    assert.ok(fixture.form.template.rows.some((r) => Array.isArray(r.segments)),
      'cần hàng biểu mẫu dạng segments');
  });
});
