/**
 * frontend/tests/listening-test-player.test.mjs
 *
 * LEGACYJS-0075 W5c: listening-test-player.js is deleted; Next player
 * runtime, audio controls, endpoint contracts, template renderers, save
 * queue, and parser fixture behavior live in
 * listening-test-native-controller.test.mjs,
 * tests/react/listening-test-room*.test.tsx, and
 * tests/react/listening-w5c-behavior.test.tsx.
 * Kept here: retired legacy shell HTML markup, shared ielts-test-paper.css
 * layout/dark-mode/typography guards, backend strip_map_description check,
 * and listening-segment-templates.json shape check.
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { readListeningRouterSource } from './fixtures/listening-router-source.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HTML_PATH = join(__dirname, '..', 'pages', 'listening-test.html');
const HTML = readFileSync(HTML_PATH, 'utf8');


describe('Sprint 13.5 — player page shell', () => {

  it('mounts <aver-chrome active="listening">', () => {
    assert.match(
      HTML,
      /<aver-chrome\s+active=["']listening["']\s*>\s*<\/aver-chrome>/,
    );
  });

  it('declares the three primary view sections (prestart / player / result)', () => {
    assert.match(HTML, /id="ft-prestart"/);
    assert.match(HTML, /id="ft-player"/);
    assert.match(HTML, /id="ft-result"/);
  });

  it('renders pre-start rules including the no-seek rule', () => {
    assert.match(HTML, /không tua lại/i);
    assert.match(HTML, /id="btn-start"/);
  });

  it('keeps briefing slots for practice versus full tests', () => {
    assert.match(HTML, /id="ft-prestart-audio-rule"/);
    assert.match(HTML, /id="ft-prestart-control-rule"/);
  });

  it('exposes audio controls but NO seek input (Cambridge constraint)', () => {
    // Sprint 13.5.7 — Cambridge audio authenticity strict: only Play
    // button + volume slider. No seek, no speed control, no pause.
    assert.match(HTML, /id="btn-playpause"/);
    assert.match(HTML, /id="ft-volume"/);
    // The progress bar must NOT be wired as a seekable <input type="range">.
    const seekRange = /<input[^>]*type=["']range["'][^>]*(?:seek|currentTime|progress)/i;
    assert.ok(!seekRange.test(HTML), 'audio seek input must not be present');
    // Speed-control buttons removed in Sprint 13.5.7.
    assert.ok(!/data-speed="0\.75"/.test(HTML),
      'speed buttons must not render — Cambridge audio plays at 1.0× only');
    assert.ok(!/data-speed="1\.25"/.test(HTML),
      'speed buttons must not render — Cambridge audio plays at 1.0× only');
  });

  it('renders progress text ("Đã trả lời X / 40") + the submit button', () => {
    assert.match(HTML, /Đã trả lời/);
    assert.match(HTML, /id="ft-answered"/);
    assert.match(HTML, /id="btn-submit"/);
  });

  it('declares all result-panel slots (score / band / pct / sections / traps / per-q)', () => {
    assert.match(HTML, /id="res-score"/);
    assert.match(HTML, /id="res-band"/);
    assert.match(HTML, /id="res-pct"/);
    assert.match(HTML, /id="res-sections"/);
    assert.match(HTML, /id="res-trap"/);
    assert.match(HTML, /id="res-per-q"/);
  });

  it('uses canonical tokens — no unexpected hex literals', () => {
    assert.match(HTML, /var\(--av-brand-teal-700\)/);
    const hex = HTML.match(/#[0-9a-fA-F]{3,6}/g) || [];
    const allowed = new Set(['#FEF2F2', '#991B1B', '#FECACA', '#DC2626']);
    for (const h of hex) {
      assert.ok(allowed.has(h),
        `unexpected hex literal ${h} in listening-test.html`);
    }
  });

  it('loads the Listening flow UI layer and test kind slot', () => {
    assert.match(HTML, /\/css\/listening-test-ui\.css/);
    assert.match(HTML, /id="ft-kind"/);
  });

  it('gives answer review an explicit next-step action group', () => {
    assert.match(HTML, /class="ft-result-actions"/);
    assert.match(HTML, /BƯỚC TIẾP THEO/);
    assert.match(HTML, /id="res-chuabai"/);
  });
});


// ── Sprint 13.5.2 — Cambridge IELTS-authentic visual layout ──

describe('Sprint 13.5.2 — IELTS-authentic page CSS hookup', () => {

  it('loads /css/ielts-test-paper.css', () => {
    assert.match(HTML, /\/css\/ielts-test-paper\.css/);
  });

  it('CSS sheet declares the Cambridge accent + serif tokens', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /--ielts-paper-accent:\s*#1e3a5f/);
    assert.match(CSS, /--ielts-paper-serif:\s*Georgia/);
  });

  it('CSS sheet defines circled question number + dotted gap input', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /\.ielts-question-num[\s\S]+?border-radius:\s*50%/);
    assert.match(CSS, /\.ielts-gap-input[\s\S]+?border-bottom:\s*1\.5px\s+dotted/);
  });

  it('CSS sheet overrides the IELTS palette under [data-theme="dark"]', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /\[data-theme="dark"\][\s\S]+?--ielts-paper-bg:\s*#1a1a1a/);
  });

  it('CSS sheet has a mobile media query at 768px', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /@media\s*\(max-width:\s*768px\)/);
  });
});


// ── Sprint 13.5.5 — tab navigation ─────────────────────────────────────

describe('Sprint 13.5.5 — tab navigation markup + CSS', () => {

  it('player markup declares 4 tabs with PART labels + per-tab progress slots', () => {
    assert.match(HTML, /<nav class="ielts-tabs"[^>]*id="ft-tabs"[^>]*role="tablist"/);
    for (const n of [1, 2, 3, 4]) {
      assert.match(HTML, new RegExp(`data-tab="${n}"`));
      assert.match(HTML, new RegExp(`PART ${n}`));
      assert.match(HTML, new RegExp(`data-tab-progress="${n}"`));
    }
  });

  it('first tab starts active + aria-selected="true"', () => {
    assert.match(HTML, /class="ielts-tab active"[^>]*data-tab="1"[^>]*aria-selected="true"/);
  });

  it('CSS hides .ielts-section[hidden] so inactive tabs disappear', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /\.ielts-section\[hidden\][\s\S]+?display:\s*none\s*!important/);
  });
});


describe('Sprint 13.5.5 — sticky progress tracker (40 squares)', () => {

  it('page markup declares the tracker + 40-square bar + submit button', () => {
    assert.match(HTML, /<footer class="ielts-progress-tracker"[^>]*id="ft-progress-tracker"/);
    assert.match(HTML, /id="ft-progress-bar"/);
    assert.match(HTML, /id="btn-submit"/);
    assert.match(HTML, /class="btn-submit-final"/);
  });

  it('CSS defines the progress-square grid (20 cols desktop ×2 rows, 10 cols tablet, 5 cols mobile)', () => {
    // Sprint 13.5.8 — grid moved from a single 40-col row to a 20-col
    // × 2-row layout so 40 squares always fit the test-paper column.
    // Tablet stacks to 10×4; ultra-narrow (<480px) collapses to 5×8.
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /\.ielts-progress-bar\s*\{[\s\S]+?grid-template-columns:\s*repeat\(20,\s*minmax\(24px,\s*1fr\)\)/);
    assert.match(CSS, /@media\s*\(\s*max-width:\s*768px\s*\)[\s\S]+?grid-template-columns:\s*repeat\(10,\s*minmax\(28px,\s*1fr\)\)/);
    assert.match(CSS, /@media\s*\(\s*max-width:\s*480px\s*\)[\s\S]+?grid-template-columns:\s*repeat\(5,\s*1fr\)/);
  });

  it('CSS sticky-positions the tracker at the bottom of the viewport', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /\.ielts-progress-tracker\s*\{[\s\S]+?position:\s*sticky[\s\S]+?bottom:\s*0/);
  });

  it('CSS defines the .answered + .current visual states on squares', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /\.progress-square\.answered\b/);
    assert.match(CSS, /\.progress-square\.current\b/);
  });
});


describe('Sprint 13.5.5 — dark-mode CSS override', () => {
  it('CSS dark-mode override styles the tabs + tracker', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    assert.match(CSS, /\[data-theme="dark"\]\s+\.ielts-tabs\b/);
    assert.match(CSS, /\[data-theme="dark"\]\s+\.ielts-progress-tracker\b/);
  });
});


// ── Sprint 13.5.7 — Cambridge UI polish (audio + narrator + layout) ──────

describe('Sprint 13.5.7 — Cambridge audio authenticity', () => {

  it('Play button still mounted (single-shot start)', () => {
    assert.match(HTML, /id="btn-playpause"/);
    // Default label is the play glyph; the JS swaps it to "Đang phát"
    // / "Đã hết" as state changes.
    assert.match(HTML, /▶ Play/);
  });

  it('volume slider still present (Cambridge allows volume adjustment)', () => {
    assert.match(HTML, /id="ft-volume"/);
    assert.match(HTML, /type="range"[^>]+id="ft-volume"/);
  });

  it('NO speed-control buttons render in markup', () => {
    assert.ok(!/ft-speed-btn/.test(HTML),
      'speed buttons removed in 13.5.7');
    assert.ok(!/ft-speed-group/.test(HTML),
      'speed group container removed in 13.5.7');
    assert.ok(!/data-speed=/.test(HTML),
      'data-speed attributes removed in 13.5.7');
  });

  it('NO speed-control CSS rules remain in the inline page styles', () => {
    assert.ok(!/\.ft-speed-btn\s*\{/.test(HTML),
      'inline .ft-speed-btn CSS removed in 13.5.7');
    assert.ok(!/\.ft-speed-group\s*\{/.test(HTML),
      'inline .ft-speed-group CSS removed in 13.5.7');
  });
});


describe('Sprint 13.5.7 — progress tracker fits container + submit button', () => {
  const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
  const CSS = readFileSync(CSS_PATH, 'utf8');

  it('tracker constrains itself with box-sizing + max-width 100%', () => {
    assert.match(CSS, /\.ielts-progress-tracker\s*\{[\s\S]+?max-width:\s*100%[\s\S]+?box-sizing:\s*border-box/);
  });

  it('progress bar uses 20-col × 2-row grid so 40 squares never overflow (Sprint 13.5.8)', () => {
    assert.match(CSS,
      /\.ielts-progress-bar\s*\{[\s\S]+?grid-template-columns:\s*repeat\(20,\s*minmax\(24px,\s*1fr\)\)/);
  });

  it('progress bar caps width at 800px and centres itself (Sprint 13.5.8)', () => {
    const m = /\.ielts-progress-bar\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m, '.ielts-progress-bar rule not found');
    assert.match(m[1], /max-width:\s*800px/);
    assert.match(m[1], /margin:\s*0\s+auto/);
  });

  it('mobile grid uses minmax(28px, 1fr) for thumb-friendly squares', () => {
    assert.match(CSS,
      /@media\s*\(\s*max-width:\s*768px\s*\)[\s\S]+?grid-template-columns:\s*repeat\(10,\s*minmax\(28px,\s*1fr\)\)/);
  });

  it('submit button has min-width + nowrap + flex-shrink:0 so text cannot truncate', () => {
    const m = /\.btn-submit-final\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m, '.btn-submit-final rule not found');
    assert.match(m[1], /min-width:\s*100px/);
    assert.match(m[1], /white-space:\s*nowrap/);
    assert.match(m[1], /flex-shrink:\s*0/);
  });

  it('progress summary wraps + gaps so cramped layouts stack cleanly', () => {
    const m = /\.ielts-progress-summary\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m);
    assert.match(m[1], /flex-wrap:\s*wrap/);
    assert.match(m[1], /gap:\s*var\(--av-space-3\)/);
  });
});


describe('Sprint 13.5.7 — MCQ + responsive padding adjustments', () => {
  const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
  const CSS = readFileSync(CSS_PATH, 'utf8');

  it('MCQ options padding-left reduced from --av-space-6 to --av-space-4', () => {
    // The matched rule must NOT carry --av-space-6 inside the
    // padding-left declaration any more.
    const m = /\.ielts-mcq-options\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m, '.ielts-mcq-options rule not found');
    assert.match(m[1], /padding-left:\s*var\(--av-space-4\)/);
    assert.ok(!/padding-left:\s*var\(--av-space-6\)/.test(m[1]),
      'old --av-space-6 padding removed in 13.5.7');
  });

  it('MCQ option rows use flex with fixed 8px gap + baseline alignment (Sprint 13.5.8)', () => {
    const m = /\.ielts-mcq-option\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m);
    assert.match(m[1], /display:\s*flex/);
    assert.match(m[1], /align-items:\s*baseline/);
    assert.match(m[1], /gap:\s*8px/);
    assert.ok(!/gap:\s*var\(--av-space-2\)/.test(m[1]),
      'flex-var gap replaced with fixed 8px in 13.5.8');
  });

  it('progress square mobile min-height bumped to 24px for touch (was 18px)', () => {
    // Easier-to-tap squares on small screens.
    assert.match(CSS,
      /@media\s*\(\s*max-width:\s*768px\s*\)[\s\S]+?\.progress-square\s*\{\s*min-height:\s*24px/);
  });

  it('Sprint 13.5.6 map-image clamp survives the layout pass', () => {
    // Regression — the .ielts-map-rendered max-height must stay so the
    // image doesn't break the test-paper column post-13.5.7 changes.
    assert.match(CSS, /\.ielts-map-rendered[\s\S]+?max-height:\s*480px/);
  });

  it('dark-mode rules cover both tracker and submit button (regression guard)', () => {
    assert.match(CSS, /\[data-theme="dark"\]\s+\.ielts-progress-tracker\b/);
    assert.match(CSS, /\[data-theme="dark"\]\s+\.btn-submit-final\b/);
  });
});


describe('Sprint 13.5.8 — progress tracker 2-row layout', () => {
  const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
  const CSS = readFileSync(CSS_PATH, 'utf8');

  it('desktop grid is exactly 20 cols (40 squares reflow into 2 rows)', () => {
    const m = /\.ielts-progress-bar\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m, '.ielts-progress-bar rule not found');
    assert.match(m[1], /grid-template-columns:\s*repeat\(20,\s*minmax\(24px,\s*1fr\)\)/);
    assert.ok(!/repeat\(40,/.test(m[1]),
      'Sprint 13.5.7 single-row 40-col layout must be gone');
  });

  it('grid-auto-rows pins both rows to ≥28px (matches square min-height)', () => {
    const m = /\.ielts-progress-bar\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m);
    assert.match(m[1], /grid-auto-rows:\s*minmax\(28px,\s*auto\)/);
  });

  it('gap bumped from 3px to 4px so squares breathe in the 2-row layout', () => {
    const m = /\.ielts-progress-bar\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m);
    assert.match(m[1], /gap:\s*4px/);
  });

  it('grid is centred via margin: 0 auto and capped at 800px', () => {
    const m = /\.ielts-progress-bar\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m);
    assert.match(m[1], /max-width:\s*800px/);
    assert.match(m[1], /margin:\s*0\s+auto/);
  });

  it('ultra-narrow (≤480px) collapses to 5-col grid', () => {
    assert.match(CSS,
      /@media\s*\(\s*max-width:\s*480px\s*\)[\s\S]+?\.ielts-progress-bar\s*\{[\s\S]+?grid-template-columns:\s*repeat\(5,\s*1fr\)/);
  });
});


describe('Sprint 13.5.8 — plan-label CSS & backend strip_map_description', () => {
  it('CSS defines the .ielts-plan-no-image notice block', () => {
    const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
    const CSS = readFileSync(CSS_PATH, 'utf8');
    const m = /\.ielts-plan-no-image\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m, '.ielts-plan-no-image rule not found');
    assert.match(m[1], /background:\s*#fef9e7/);
    assert.match(m[1], /border:\s*1px\s+solid\s+#f5d564/);
  });

  it('backend student endpoint strips map_description (defense-in-depth)', () => {
    const PY = readListeningRouterSource();
    // The student endpoint must call .pop("map_description", None) on
    // the payload (and on payload.metadata if present) for plan-label
    // exercises so the description never leaves the server.
    assert.match(PY, /payload\.pop\(["']map_description["'],\s*None\)/);
    assert.match(PY, /metadata"?\]\.pop\(["']map_description["'],\s*None\)/);
  });
});


describe('Sprint 13.5.8 — MCQ tight inline layout CSS', () => {
  const CSS_PATH = join(__dirname, '..', 'css', 'ielts-test-paper.css');
  const CSS = readFileSync(CSS_PATH, 'utf8');

  it('CSS styles the .ielts-mcq-option-text slot with flex:1 + min-width:0', () => {
    const m = /\.ielts-mcq-option-text\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m, '.ielts-mcq-option-text rule not found');
    assert.match(m[1], /flex:\s*1/);
    assert.match(m[1], /min-width:\s*0/);
  });

  it('CSS styles the inline letter <strong> with the paper accent', () => {
    const m = /\.ielts-mcq-option\s+strong\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m, '.ielts-mcq-option strong rule not found');
    assert.match(m[1], /color:\s*var\(--ielts-paper-accent\)/);
    assert.match(m[1], /flex-shrink:\s*0/);
  });

  it('radio is shrink-locked + centred, sized 16×16 (compact inline)', () => {
    const m = /\.ielts-mcq-option\s+input\[type="radio"\]\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m);
    assert.match(m[1], /flex-shrink:\s*0/);
    assert.match(m[1], /width:\s*16px/);
    assert.match(m[1], /height:\s*16px/);
    assert.match(m[1], /margin:\s*0\b/);
  });

  it('hover state preserved on .ielts-mcq-option:hover', () => {
    assert.match(CSS, /\.ielts-mcq-option:hover\s*\{[\s\S]+?background:\s*var\(--ielts-paper-surface-alt\)/);
  });

  it('option list still stacks vertically with 4px gap (regression)', () => {
    const m = /\.ielts-mcq-options\s*\{([\s\S]+?)\n\}/m.exec(CSS);
    assert.ok(m);
    assert.match(m[1], /flex-direction:\s*column/);
    assert.match(m[1], /gap:\s*4px/);
  });

  it('dark-mode coverage for plan-no-image notice (theme parity)', () => {
    assert.match(CSS, /\[data-theme="dark"\]\s+\.ielts-plan-no-image\b/);
  });
});


describe('listening-parser-render — segment fixture exercises both table and form shapes', () => {
  const fixture = JSON.parse(readFileSync(
    join(__dirname, 'fixtures', 'listening-segment-templates.json'), 'utf8'));

  it('the fixture actually exercises both new shapes', () => {
    const rows = fixture.table.template.rows.flat();
    assert.ok(rows.some((c) => Array.isArray(c)), 'cần ô dạng mảng');
    assert.ok(rows.some((c) => c && !Array.isArray(c) && c.q_num != null),
              'cần giữ ô dạng phẳng cũ');
    assert.ok(fixture.form.template.rows.some((r) => Array.isArray(r.segments)),
              'cần hàng biểu mẫu dạng segments');
  });
});
