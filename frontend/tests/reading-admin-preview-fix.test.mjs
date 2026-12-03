/**
 * frontend/tests/reading-admin-preview-fix.test.mjs
 *
 * Sentinels for two coupled admin-reading fixes:
 *   Item 1 — preview 404: the library preview/delete buttons must render only
 *            for genuine reading_tests rows (where slug === test_id), gated on
 *            the active filter — NOT on the per-row library, which also matches
 *            L3 *passage* rows (library='l3_test', slug=<passage-slug>) in the
 *            unfiltered view and previously passed the passage slug as test_id
 *            → 404.
 *   Item 2 — the diagram/flow image manager is folded INTO the per-test preview
 *            (was a standalone "type a test_id" panel on /admin/reading/content).
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { READING_DIAGRAM_TYPES, readingPreviewHref } from '../lib/admin-reading-preview-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

let previewHtml, contentHtml;
before(() => {
  previewHtml = read('frontend/pages/admin/reading/preview.html');
  contentHtml = read('frontend/pages/admin/reading/content.html');
});


describe('Item 1 — preview link never passes a passage slug as test_id (Next UI exercised in admin-reading-w4c.test.tsx)', () => {
  test('readingPreviewHref builds query with test_id and optional passage context (#363)', () => {
    assert.equal(readingPreviewHref('AVR-TEST-9', null, { library: 'l3_test', page: 1 }), '/admin/reading/preview?test_id=AVR-TEST-9&from=reading-content&library=l3_test');
    assert.equal(readingPreviewHref('AVR-TEST-9', 12), '/admin/reading/preview?test_id=AVR-TEST-9#q12');
  });
});


describe('Item 2 — diagram/flow image manager folded into preview', () => {
  test('READING_DIAGRAM_TYPES includes diagram_label_completion and flow_chart_completion', () => {
    assert.deepEqual([...READING_DIAGRAM_TYPES].sort(), ['diagram_label_completion', 'flow_chart_completion']);
  });

  test('preview.html fixture links admin-reading.css (reuses .ar-diagram-* styles)', () => {
    assert.match(previewHtml, /css\/admin-reading\.css/);
  });

  test('standalone "type a test_id" diagram manager absent from content.html', () => {
    assert.doesNotMatch(contentHtml, /id="ar-diagram-test-id"/);
  });
});
