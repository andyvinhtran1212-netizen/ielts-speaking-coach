/**
 * frontend/tests/listening-landing-counts.test.mjs
 *
 * LEGACYJS-0075 W5b: listening-{landing,browse,list-paging,practice,skills,
 * tests-list,mini-test,analytics}.js are deleted. Their count-gating, paging,
 * lookup-failure, practice grouping, and analytics mode-label behaviors are
 * verified in tests/react/listening-w5b-behavior.test.tsx,
 * listening-library-loading-navigation.test.tsx, and verify-listening-*-flow.mjs.
 * Kept here: backend migration/router cross-checks and W5c listening-test-player.js
 * guards.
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

describe('shared player knows the practice library', () => {
  const PLAYER = read('js', 'listening-test-player.js');

  it('practice gets scrub/replay like the other practice modes', () => {
    assert.match(PLAYER, /tt === 'mini' \|\| tt === 'drill' \|\| tt === 'practice'/);
  });

  it('back link returns to the library the learner came from', () => {
    const block = PLAYER.split('const BACK_TARGETS = {')[1].split('};')[0];
    for (const [k, href] of [['full', '/listening/tests'],
                             ['mini', '/listening/mini-test'],
                             ['drill', '/listening/skills'],
                             ['practice', '/listening/practice']]) {
      assert.match(block, new RegExp(`${k}:\\s*'${href.replace(/[/.]/g, '\\$&')}'`),
        `back target for ${k} missing — the learner lands on the wrong shelf`);
    }
  });
});

describe('analytics backend enumerates all persisted test types', () => {
  it('backend enumerates mini, drill, full and practice', () => {
    const be = readListeningRouterSource();
    assert.match(be, /types = \("mini", "drill", "full", "practice"\)/);
  });
});
