/**
 * frontend/tests/reading-rich-imgprompt.test.mjs
 *
 * reading-rich Part B — the extracted IMG-PROMPT (Part A → passage
 * metadata.img_prompts; surfaced by the admin preview serve) is shown next to
 * each diagram/flow block's #374 upload control on the run's LEAD question,
 * collapsible + a copy button, for the copy → generate-externally → upload
 * workflow. Matched to its block by qrange. Graceful when a block has none.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

// LEGACYJS-0075 W4c: admin-reading-preview.js is deleted; IMG-PROMPT preview
// UI rendering & clipboard copy are exercised in tests/react/admin-reading-w4c.test.tsx.
import { imagePromptForQuestion } from '../lib/admin-reading-preview-model.mjs';

const css = read('frontend/css/admin-reading.css');
const router = read('backend/routers/admin_reading.py');


describe('A — serve surfaces img_prompts (deployed-only)', () => {
  test('admin preview select includes metadata + maps it to img_prompts', () => {
    assert.match(router, /admin_get_reading_test[\s\S]{0,1200}status,metadata/);
    assert.match(router, /p\["img_prompts"\]\s*=\s*\(p\.pop\("metadata", None\) or \{\}\)\.get\("img_prompts"\)/);
  });
});


describe('B — prompt matched to its run lead by qrange', () => {
  test('a prompt is matched to its run lead by qrange low bound (React copy flow in admin-reading-w4c.test.tsx)', () => {
    const passage = { imagePrompts: [{ id: 'IMG-2-3', type: 'diagram', qrange: '2–3', prompt: 'Draw <x>' }] };
    assert.equal(imagePromptForQuestion(passage, 2)?.prompt, 'Draw <x>');
    assert.equal(imagePromptForQuestion(passage, 3), null);
  });
});


describe('C — graceful + styles', () => {
  test('no matching prompt → returns null', () => {
    assert.equal(imagePromptForQuestion({ imagePrompts: [] }, 2), null);
  });

  test('prompt styles are token-driven (no undefined --av-space)', () => {
    const block = css.replace(/\/\*[\s\S]*?\*\//g, '')
      .match(/\.ar-imgprompt[\s\S]*?(?=\n\/\*|\n\.ar-(?!imgprompt)|$)/);
    assert.ok(block, 'ar-imgprompt styles present');
    assert.match(block[0], /var\(--av-/);
    assert.ok(!/--av-space-(5|7|9|10|11|13|14|15)\b/.test(block[0]));
  });
});
