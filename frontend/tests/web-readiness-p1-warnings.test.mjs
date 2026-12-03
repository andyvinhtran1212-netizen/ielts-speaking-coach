/**
 * web-readiness-p1-warnings.test.mjs — P1 W-0 safety banners.
 *
 * Pins that import warnings (dropped rows / unrecognised type labels) surface
 * as a RED banner on the admin preview — never silent. Reading gets a new
 * .ar-warnings banner; Listening already renders import_result.warnings.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...r) => readFileSync(join(__dirname, '..', ...r), 'utf8');

// LEGACYJS-0075 W4c: admin-reading.js is deleted; warnings render in Next.
import { normalizeReadingImport } from '../lib/admin-reading-content-model.mjs';

const READING_NEXT = read('app', '(authed-admin-reading-content)', 'admin', 'reading', 'content', 'admin-reading-content.tsx');
const READING_NEXT_CSS = read('public', 'css', 'admin-reading-content-next.css');
const READING_CSS = read('css', 'admin-reading.css');


describe('P1 — reading import warnings banner (W-0)', () => {
  test('renders non-blocking warnings into .arc-issues.is-warning', () => {
    const parsed = normalizeReadingImport({ dry_run: true, parsed_data: { slug: 'x' }, validation_errors: [], warnings: ['w1'] }, true);
    assert.deepEqual(parsed.warnings, ['w1']);
    assert.match(READING_NEXT, /preview\.warnings\.length && <div className="arc-issues is-warning">/);
    assert.match(READING_NEXT, /preview\.warnings\.map\(/);
  });
  test('warnings do NOT block commit (non-fatal; recovered rows still importable)', () => {
    assert.match(READING_NEXT, /disabled=\{busy \|\| !!preview\.validationErrors\.length\}/);
    assert.doesNotMatch(READING_NEXT, /disabled=\{[^}]*warnings\.length/);
  });
  test('.arc-issues.is-warning and legacy .ar-warnings styled with warning/error tokens', () => {
    assert.match(READING_NEXT_CSS, /\.arc-issues\.is-warning\s*\{[^}]*var\(--av-warning/);
    assert.match(READING_CSS, /\.ar-warnings\s*\{[^}]*var\(--av-error/);
  });
});

