import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-admin)/(grammar)', 'admin', 'grammar', 'page.tsx');
const LAYOUT = read('app', '(authed-admin)', 'layout.tsx') + read('app', '(authed-admin)', '(grammar)', 'layout.tsx');
const CHROME = read('public', 'js', 'components', 'aver-admin-chrome.js');
const OVERVIEW = read('app', '(authed-admin)', '(overview)', 'admin', 'admin-overview.tsx');
const CONFIG = read('next.config.ts');
const WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');

describe('/admin/grammar native hub', () => {
  test('owns the canonical route', () => {
    // Legacy public/pages/admin/grammar/index.html & admin-grammar-hub-next.css
    // retired in mục 662 · D-799 (TESTPOLICY-0057).
    assert.match(PAGE, /function AdminGrammarPage/);
    assert.doesNotMatch(CONFIG, /source:\s*['"]\/admin\/grammar['"]/);
    assert.match(CHROME, /section: 'grammar',[^\n]*href: '\/admin\/grammar'/);
    assert.match(OVERVIEW, /grammar: '\/admin\/grammar'/);
  });

  test('fails closed on canonical backend-owned admin truth', () => {
    assert.match(PAGE, /<AdminAccessGate>/);
    assert.match(PAGE, /<aver-admin-chrome active="grammar">/);
    assert.match(LAYOUT, /<AuthedShell/);
    assert.match(LAYOUT, /chrome="admin"/);
    assert.match(LAYOUT, /utilityLayer=\{false\}/);
    assert.match(LAYOUT, /tailwindLayer=\{false\}/);
  });

  test('states the file-based publishing contract without inventing mutations', () => {
    assert.match(PAGE, /backend\/content\/&lt;category&gt;\/&lt;slug&gt;\.md/);
    assert.match(PAGE, /Sửa Markdown/);
    assert.match(PAGE, /Review &amp; commit/);
    assert.match(PAGE, /Auto-deploy/);
    assert.match(PAGE, /FILE-BASED/);
    assert.doesNotMatch(PAGE, /window\.api\.|\bfetch\(|onClick=|<form/);
  });

  test('exposes every real destination and the learner preview', () => {
    for (const href of [
      '/grammar',
      '/admin/grammar/articles',
      '/admin/grammar/analytics',
      '/admin/grammar/recommend-test',
      '/admin/vocab/topics?skill_area=grammar',
    ]) assert.ok(PAGE.includes(`href: '${href}'`) || PAGE.includes(`href="${href}"`), href);
    assert.match(PAGE, /grh-card/);
    assert.match(PAGE, /destinations\.map/);
  });

  test('keeps browser flow ownership in CI', () => {
    assert.match(WORKFLOW, /frontend\/app\/\(authed-admin\)\/\(grammar\)\/\*\*/);
    assert.match(WORKFLOW, /verify-admin-grammar-flow\.mjs/);
  });
});
