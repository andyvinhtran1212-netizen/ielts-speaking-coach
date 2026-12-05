/**
 * frontend/tests/bundle-import-ui.test.mjs
 *
 * bundle-import-ui — the admin content page gains a 2-file (đề + giải) upload
 * that posts to POST /admin/reading/content/import-bundle (Part A #376). The
 * prose format has no YAML frontmatter, so it can't use the single-file
 * dropzone; the answer keys live in the GIẢI file, so both files go together.
 * Reuses the single-file dry-run → preview → commit panel. The single-file
 * YAML import must stay intact.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { readingPreviewRows } from '../lib/admin-reading-content-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

const html = read('frontend/pages/admin/reading/content.html');
const router = read('backend/routers/admin_reading.py');


describe('A — bundle UI markup (retired fixture; Next UI exercised in admin-reading-w4c.test.tsx)', () => {
  test('content.html fixture keeps two labelled file inputs in a bundle section', () => {
    assert.match(html, /class="ar-bundle"/);
    assert.match(html, /id="ar-bundle-test"[^>]*type="file"/);
    assert.match(html, /id="ar-bundle-solution"[^>]*type="file"/);
    assert.match(html, /Import full test/);
  });
});


describe('B — bundle preview model (UI dry-run → preview → commit in admin-reading-w4c.test.tsx)', () => {
  test('readingPreviewRows surfaces bundle_summary translation / IMG-PROMPT / solution counts', () => {
    const rows = readingPreviewRows(
      { content_type: 'reading_full_test', library: 'l3_test', test_id: 'T1', title: 'Test 1', module: 'academic', time_limit_minutes: 60, passage_count: 3, total_questions: 40 },
      { passages_with_translation: 2, img_prompt_blocks: 1, questions_with_solution: 35 },
    );
    assert.deepEqual(rows.slice(-3), [
      { label: 'Passage có bản dịch', value: '2' },
      { label: 'Cụm IMG-PROMPT', value: '1' },
      { label: 'Câu có giải chi tiết', value: '35' },
    ]);
  });
});


describe('D — backend endpoint adds bundle_summary', () => {
  test('import-bundle attaches translation / img-prompt / solution counts', () => {
    assert.match(router, /result\["bundle_summary"\]\s*=\s*\{/);
    assert.match(router, /"passages_with_translation":/);
    assert.match(router, /"img_prompt_blocks":/);
    assert.match(router, /"questions_with_solution":/);
  });
});
