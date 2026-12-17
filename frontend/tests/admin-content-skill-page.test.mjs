import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  CONTENT_SKILL_TABS,
  contentSkillHref,
  embedSkillHref,
  normalizeContentSkillTab,
  normalizeContentSubType,
  preserveSkillQueryExtras,
} from '../lib/admin-content-skill-model.mjs';
import { adminRouteFor } from '../lib/admin-nav-registry.mjs';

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
    assert.deepEqual(
      preserveSkillQueryExtras('listening', new URLSearchParams('tab=items&type=tests&test_type=full&search=cam19&page=2&unknown=x')),
      { type: 'tests', test_type: 'full', search: 'cam19', page: '2' },
    );
  });

  test('registers canonical ADMIN_FRAME_V2 redirect targets for child content routes', () => {
    const expected = [
      ['/admin/speaking/topics', '/admin/speaking?tab=items'],
      ['/admin/writing/prompts', '/admin/writing?tab=items'],
      ['/admin/writing/tips', '/admin/writing?tab=items&type=tips'],
      ['/admin/listening/tests', '/admin/listening?tab=items&type=tests'],
      ['/admin/reading/content', '/admin/reading?tab=items'],
    ];
    for (const [pattern, redirectTo] of expected) {
      assert.equal(adminRouteFor(pattern)?.redirectTo, redirectTo, `unexpected redirectTo for ${pattern}`);
    }
  });
});
