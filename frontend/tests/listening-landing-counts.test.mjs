/**
 * frontend/tests/listening-landing-counts.test.mjs
 *
 * LEGACYJS-0075 W5b+K-52f: student legacy listening scripts are deleted;
 * count-gating, paging, practice grouping, back targets, and audio policy are
 * verified in listening-test-native-controller.test.mjs and
 * tests/react/listening-w5b-behavior.test.tsx. Kept here: backend
 * migration/router cross-checks.
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { readListeningRouterSource } from './fixtures/listening-router-source.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

describe('Luyện nhanh — backend group vocabulary matches Next tabs', () => {
  it('migration documents the three practice groups', () => {
    const backend = read('..', 'backend', 'migrations', '173_listening_tests_practice_type.sql');
    for (const k of ['trap', 'section', 'curated']) {
      assert.match(backend, new RegExp(k), `migration must document group '${k}'`);
    }
  });
});

describe('analytics backend enumerates all persisted test types', () => {
  it('backend enumerates mini, drill, full and practice', () => {
    const be = readListeningRouterSource();
    assert.match(be, /types = \("mini", "drill", "full", "practice"\)/);
  });
});
