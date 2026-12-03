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
// lives in Next admin-reading-preview.tsx + lib/admin-reading-preview-model.mjs.
import { imagePromptForQuestion } from '../lib/admin-reading-preview-model.mjs';

const previewClient = read('frontend/app/(authed-admin-reading-preview)/admin/reading/preview/admin-reading-preview.tsx');
const css = read('frontend/css/admin-reading.css');
const nextCss = read('frontend/public/css/admin-reading-preview-next.css');
const router = read('backend/routers/admin_reading.py');


describe('A — serve surfaces img_prompts (deployed-only)', () => {
  test('admin preview select includes metadata + maps it to img_prompts', () => {
    // the passages select gained `metadata`, and the handler surfaces a clean
    // img_prompts list while dropping the raw metadata blob.
    assert.match(router, /admin_get_reading_test[\s\S]{0,1200}status,metadata/);
    assert.match(router, /p\["img_prompts"\]\s*=\s*\(p\.pop\("metadata", None\) or \{\}\)\.get\("img_prompts"\)/);
  });
});


describe('B — prompt rendered on the run lead, matched by qrange', () => {
  test('a prompt is matched to its run lead by qrange low bound', () => {
    const passage = { imagePrompts: [{ id: 'IMG-2-3', type: 'diagram', qrange: '2–3', prompt: 'Draw <x>' }] };
    assert.equal(imagePromptForQuestion(passage, 2)?.prompt, 'Draw <x>');
    assert.equal(imagePromptForQuestion(passage, 3), null);
    assert.match(previewClient, /const prompt = role\?\.lead \? imagePromptForQuestion\(passage,\s*question\.qNum\)/);
  });

  test('lead block renders upload control + the IMG-PROMPT (collapsible + copy)', () => {
    assert.match(previewClient, /\{prompt && <details className="arp-imgprompt">/);
    assert.match(previewClient, /<summary>Prompt tạo ảnh được trích từ file<\/summary>/);
    assert.match(previewClient, /Copy prompt<\/button>/);
  });

  test('copy button copies the raw prompt via clipboard (XSS-safe JSX render)', () => {
    assert.match(previewClient, /await navigator\.clipboard\.writeText\(prompt\.prompt\)/);
    assert.match(previewClient, /<pre id=\{`arp-imgprompt-\$\{question\.qNum\}`\}>\{prompt\.prompt\}<\/pre>/);
  });
});


describe('C — graceful + no regression', () => {
  test('no matching prompt → returns null and conditional details skips rendering', () => {
    assert.equal(imagePromptForQuestion({ imagePrompts: [] }, 2), null);
    assert.match(previewClient, /\{prompt && <details className="arp-imgprompt">/);
  });

  test('#374 upload control + non-lead shared-note unchanged', () => {
    assert.match(previewClient, /onUpload\(question,\s*file\)/);
    assert.match(previewClient, /upload-diagram-image/);
    assert.match(previewClient, /Dùng chung ảnh sơ đồ với Q\{role\.leadQNum\}/);
  });

  test('prompt styles are token-driven (no undefined --av-space)', () => {
    const block = css.replace(/\/\*[\s\S]*?\*\//g, '')
      .match(/\.ar-imgprompt[\s\S]*?(?=\n\/\*|\n\.ar-(?!imgprompt)|$)/);
    assert.ok(block, 'ar-imgprompt styles present');
    assert.match(block[0], /var\(--av-/);
    assert.ok(!/--av-space-(5|7|9|10|11|13|14|15)\b/.test(block[0]));
    assert.match(nextCss, /\.arp-imgprompt/);
  });
});
