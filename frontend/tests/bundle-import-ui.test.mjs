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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');

const html = read('frontend/pages/admin/reading/content.html');
// LEGACYJS-0075 W4c: admin-reading.js is deleted; bundle & single import live
// in app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx
// and lib/admin-reading-content-model.mjs.
const adminClient = read('frontend/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx');
const adminModel = read('frontend/lib/admin-reading-content-model.mjs');
const router = read('backend/routers/admin_reading.py');


describe('A — bundle UI markup (đề + giải inputs)', () => {
  test('content.html fixture keeps two labelled file inputs in a bundle section', () => {
    assert.match(html, /class="ar-bundle"/);
    assert.match(html, /id="ar-bundle-test"[^>]*type="file"/);
    assert.match(html, /id="ar-bundle-solution"[^>]*type="file"/);
    assert.match(html, /Import full test/);
  });
  test('Next page keeps two labelled file inputs (File đề + File giải)', () => {
    assert.match(adminClient, /<label>File đề<input type="file"/);
    assert.match(adminClient, /<label>File giải<input type="file"/);
    assert.match(adminClient, /Full test đề \+ giải/);
  });
});


describe('B — bundle JS flow (dry-run → preview → commit)', () => {
  test('picking both files runs a dry-run preview against /import-bundle', () => {
    const start = adminClient.indexOf('const dryRunBundle =');
    const fn = adminClient.slice(start, adminClient.indexOf('const commitImport =', start));
    assert.match(fn, /if \(!nextTest \|\| !nextSolution\) return/);
    assert.match(fn, /\/admin\/reading\/content\/import-bundle\?dry_run=true/);
    assert.match(fn, /form\.append\('test_file',\s*nextTest\)/);
    assert.match(fn, /form\.append\('solution_file',\s*nextSolution\)/);
  });

  test('commit routes by mode to the bundle endpoint (published)', () => {
    const start = adminClient.indexOf('const commitImport =');
    const fn = adminClient.slice(start, adminClient.indexOf('const runAction =', start));
    assert.match(fn, /if \(importMode === 'bundle'\)/);
    assert.match(fn, /\/admin\/reading\/content\/import-bundle\?dry_run=false&published=true/);
  });

  test('one file only → keeps partial selection until both files chosen (no dry-run error)', () => {
    const start = adminClient.indexOf('const dryRunBundle =');
    const fn = adminClient.slice(start, adminClient.indexOf('const commitImport =', start));
    assert.match(fn, /setTestFile\(nextTest\); setSolutionFile\(nextSolution\)/);
    assert.match(fn, /if \(!nextTest \|\| !nextSolution\) return;/);
  });

  test('preview surfaces the bundle_summary (translation / IMG-PROMPT / solution)', () => {
    assert.match(adminModel, /const summary = objectOf\(bundleSummary\)/);
    assert.match(adminModel, /'Passage có bản dịch',\s*summary\.passages_with_translation/);
    assert.match(adminModel, /'Cụm IMG-PROMPT',\s*summary\.img_prompt_blocks/);
    assert.match(adminModel, /'Câu có giải chi tiết',\s*summary\.questions_with_solution/);
    assert.match(adminClient, /previewRows\(preview\.parsed,\s*preview\.bundleSummary\)/);
  });

  test('resetImport clears the bundle state + inputs', () => {
    const start = adminClient.indexOf('const resetImport =');
    const fn = adminClient.slice(start, adminClient.indexOf('const dryRunSingle =', start));
    assert.match(fn, /setSingleFile\(null\); setTestFile\(null\); setSolutionFile\(null\); setMini\(false\)/);
    assert.match(fn, /setImportMode\('single'\)/);
  });
});


describe('C — single-file YAML import intact (no regression)', () => {
  test('single-file pick still posts to /import (not the bundle endpoint)', () => {
    const start = adminClient.indexOf('const dryRunSingle =');
    const fn = adminClient.slice(start, adminClient.indexOf('const dryRunBundle =', start));
    assert.match(fn, /\/admin\/reading\/content\/import\?dry_run=true/);
    assert.match(fn, /setImportMode\('single'\)/);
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
