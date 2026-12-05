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

// LEGACYJS-0075 W4c: admin-reading.js is deleted; UI warnings banner & non-blocking commit
// behavior live in AdminReadingContent and are executed in tests/react/admin-reading-w4c.test.tsx.
import { normalizeReadingImport } from '../lib/admin-reading-content-model.mjs';

const READING_CSS = read('css', 'admin-reading.css');


describe('P1 — reading import warnings banner (W-0)', () => {
  test('normalizeReadingImport preserves non-blocking warnings cleanly alongside parsed_data', () => {
    const parsed = normalizeReadingImport({ dry_run: true, parsed_data: { slug: 'x' }, validation_errors: [], warnings: ['w1'] }, true);
    assert.deepEqual(parsed.warnings, ['w1']);
    assert.deepEqual(parsed.validationErrors, []);
    assert.equal(parsed.parsed.slug, 'x');
  });
  test('legacy .ar-warnings styled with error token (Next .arc-issues.is-warning tested in admin-reading-w4c.test.tsx)', () => {
    assert.match(READING_CSS, /\.ar-warnings\s*\{[^}]*var\(--av-error/);
  });
});

