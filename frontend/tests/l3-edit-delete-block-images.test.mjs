/**
 * frontend/tests/l3-edit-delete-block-images.test.mjs
 *
 * l3-edit-delete-block-images:
 *   A. L3 edit — L3 rows gain a "Sửa" (edit) action = re-import by test_id
 *      (delete already existed, attempt-safe, 20.15 D2). Dispatched via the
 *      #373 data-action dispatcher; L1/L2 actions untouched.
 *   B. Block-level image (admin) — the diagram/flow image belongs to the
 *      question BLOCK (a run of consecutive same-type Qs). The admin preview
 *      shows ONE upload control per run, on the lead question; non-lead
 *      members show a "shared image" note instead of a redundant control.
 *   C. Student render (regression pin) — already renders the image ONCE per
 *      run (first-Q-owns), with the ASCII mono-block fallback. Unchanged.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

// LEGACYJS-0075 W4c: admin-reading.js and admin-reading-preview.js are deleted;
// Next L3 edit/delete and block diagram preview UI are executed in tests/react/admin-reading-w4c.test.tsx.
import { diagramRole } from '../lib/admin-reading-preview-model.mjs';

const examJs = read('frontend/js/reading-exam.js');
const router = read('backend/routers/admin_reading.py');


describe('B — block-level diagramRole detection (React UI executed in admin-reading-w4c.test.tsx)', () => {
  test('diagramRole groups consecutive same-type runs and assigns lead to first question', () => {
    const qs = [
      { qNum: 1, type: 'diagram_label_completion' },
      { qNum: 2, type: 'diagram_label_completion' },
      { qNum: 3, type: 'flow_chart_completion' },
    ];
    assert.deepEqual(diagramRole(qs, 0), { lead: true, leadQNum: 1 });
    assert.deepEqual(diagramRole(qs, 1), { lead: false, leadQNum: 1 });
    assert.deepEqual(diagramRole(qs, 2), { lead: true, leadQNum: 3 });
  });
});


describe('C — student render unchanged (image once per run, first-Q-owns)', () => {
  test('detects runs + renders the image once via run[0].payload.image_url', () => {
    assert.match(examJs, /_consecutiveTypeRuns/);
    assert.match(examJs, /run\[0\]\.payload\.image_url/);
    assert.match(examJs, /_renderDiagramImageBlock\(run\)/);
  });

  test('ASCII mono-block fallback remains when no image', () => {
    assert.match(examJs, /exam-gap-box--mono/);
  });
});


describe('D — backend preserves uploaded images across re-import', () => {
  test('L3 question replace snapshots + restores image metadata by q_num', () => {
    assert.match(router, /_snapshot_question_images\(passage_id\)/);
    assert.match(router, /_restore_question_images\(q_rows, preserved\)/);
    // helpers preserve only the image_* template keys
    assert.match(router, /_IMAGE_TEMPLATE_KEYS\s*=\s*\(/);
    assert.match(router, /"image_storage_path",[\s\S]{0,120}"image_uploaded_by"/);
  });
});
