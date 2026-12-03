import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CONTENT_SKILL_TABS,
  contentSkillHref,
  embedSkillHref,
  normalizeContentSkillTab,
  normalizeContentSubType,
} from '../lib/admin-content-skill-model.mjs';
import { adminRouteFor } from '../lib/admin-nav-registry.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');

describe('admin-content-skill-model (G09-T37 PR 1)', () => {
  test('normalizes the four canonical tabs and defaults to items', () => {
    assert.deepEqual(CONTENT_SKILL_TABS.map((t) => t.id), ['items', 'programs', 'batches', 'review']);
    for (const tab of ['items', 'programs', 'batches', 'review']) {
      assert.equal(normalizeContentSkillTab(tab), tab);
    }
    for (const bad of [null, undefined, '', 'unknown']) {
      assert.equal(normalizeContentSkillTab(bad), 'items');
    }
  });

  test('normalizes skill sub-types and builds reload-safe URLs', () => {
    assert.equal(normalizeContentSubType('listening', 'tests'), 'tests');
    assert.equal(normalizeContentSubType('listening', 'other'), 'content');
    assert.equal(normalizeContentSubType('writing', 'tips'), 'tips');
    assert.equal(normalizeContentSubType('writing', 'other'), 'prompts');
    assert.equal(normalizeContentSubType('reading', 'tests'), null);
    assert.equal(contentSkillHref('writing', 'items', { type: 'tips', q: 'intro' }), '/admin/writing?tab=items&type=tips&q=intro');
    assert.equal(embedSkillHref('reading', '/admin/reading/content?library=l3_test&page=2'), '/admin/reading?tab=items&library=l3_test&page=2');
  });

  test('wires ADMIN_FRAME_V2 ContentSkillPage and 307 redirects across the 4 skills', () => {
    const contentDir = join(ROOT, 'components', 'admin', 'content');
    for (const name of readdirSync(contentDir)) {
      const src = readFileSync(join(contentDir, name), 'utf8');
      assert.doesNotMatch(src, /type\s*=\s*["']file["']/, `unexpected file input in ${name}`);
    }

    const hubPages = [
      read('app', '(authed-admin)/(speaking)/admin/speaking/page.tsx'),
      read('app', '(authed-admin)/(reading)/admin/reading/page.tsx'),
      read('app', '(authed-admin)/(writing)/admin/writing/page.tsx'),
      read('app', '(authed-admin-listening)/admin/listening/page.tsx'),
    ];
    for (const src of hubPages) {
      assert.match(src, /ADMIN_FRAME_V2 === '1'/);
      assert.match(src, /<ContentSkillPage/);
    }

    const tabPages = [
      ['/admin/speaking/topics', read('app', '(authed-admin)/(speaking-topics)/admin/speaking/topics/page.tsx')],
      ['/admin/writing/prompts', read('app', '(authed-admin-writing-prompts)/admin/writing/prompts/page.tsx')],
      ['/admin/writing/tips', read('app', '(authed-admin-writing-tips)/admin/writing/tips/page.tsx')],
      ['/admin/listening/tests', read('app', '(authed-admin-listening)/admin/listening/tests/page.tsx')],
      ['/admin/reading/content', read('app', '(authed-admin-reading-content)/admin/reading/content/page.tsx')],
    ];
    for (const [pattern, src] of tabPages) {
      assert.ok(adminRouteFor(pattern)?.redirectTo, `missing redirectTo for ${pattern}`);
      assert.match(src, new RegExp(`redirectUnderAdminFrameV2\\('${pattern.replace(/\//g, '\\/')}'`));
    }
  });
});
