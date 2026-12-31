// MEDIAOUT-0078 T002 (option D): the legacy Advanced Vocabulary media rewrite.
// FR-006: flag off → no rule. FR-003: every rule lands on a version directory
// whose files are byte-identical to the legacy tree they stand in for. FR-007
// (the table follows core30-manifest.json) is checked where the manifest lives,
// by `publish_private_content.py --check`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADVANCED_VOCAB_LEGACY_REWRITE_FLAG,
  buildAdvancedVocabLegacyRewrites,
} from '../tooling/advanced-vocab-legacy-rewrites.mjs';
import { ADVANCED_VOCAB_LEGACY_CHECKSUMS } from '../tooling/advanced-vocab-legacy-table.mjs';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MEDIA = path.join(FRONTEND, 'public', 'assets', 'advanced-vocab');
const LESSONS = Object.entries(ADVANCED_VOCAB_LEGACY_CHECKSUMS);

const files = (root) => {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out.sort();
};
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

describe('advanced-vocab legacy rewrites (MEDIAOUT-0078 D)', () => {
  it('produces no rule unless the flag is exactly "1" (FR-006)', () => {
    for (const value of [undefined, '', '0', 'true', 'yes', ' 1']) {
      const env = value === undefined ? {} : { [ADVANCED_VOCAB_LEGACY_REWRITE_FLAG]: value };
      assert.deepEqual(buildAdvancedVocabLegacyRewrites(env), [], `flag=${JSON.stringify(value)}`);
    }
  });

  it('the static table lists the 30 lessons once each', () => {
    assert.deepEqual(
      LESSONS.map(([lessonId]) => lessonId),
      Array.from({ length: 30 }, (_, index) => `ADV-T${String(index + 1).padStart(2, '0')}`),
    );
  });

  it('with the flag on, emits one rule per lesson onto its current version directory', () => {
    const rules = buildAdvancedVocabLegacyRewrites({ [ADVANCED_VOCAB_LEGACY_REWRITE_FLAG]: '1' });
    assert.equal(rules.length, 30);
    for (const [lessonId, checksum] of LESSONS) {
      const rule = rules.find((r) => r.source === `/assets/advanced-vocab/${lessonId}/:path*`);
      assert.ok(rule, lessonId);
      assert.equal(
        rule.destination,
        `/assets/advanced-vocab/versions/${lessonId}/${checksum}/:path*`,
      );
      assert.ok(!rule.source.startsWith('/assets/advanced-vocab/versions/'));
    }
  });

  it('rejects a malformed table entry instead of emitting a broken rule', () => {
    assert.throws(
      () => buildAdvancedVocabLegacyRewrites(
        { [ADVANCED_VOCAB_LEGACY_REWRITE_FLAG]: '1' }, { 'ADV-T01': 'not-a-checksum' },
      ),
      /invalid entry/,
    );
  });

  it('every legacy file is served byte-identically by its rewrite target (FR-003)', () => {
    let count = 0;
    for (const [lessonId, checksum] of LESSONS) {
      const legacyRoot = path.join(MEDIA, lessonId);
      const versionRoot = path.join(MEDIA, 'versions', lessonId, checksum);
      assert.ok(statSync(versionRoot).isDirectory(), versionRoot);
      const legacy = files(legacyRoot);
      assert.deepEqual(files(versionRoot), legacy, `${lessonId}: same relative paths`);
      assert.ok(legacy.length > 0, `${lessonId}: has files`);
      for (const rel of legacy) {
        assert.equal(sha(path.join(versionRoot, rel)), sha(path.join(legacyRoot, rel)), rel);
        count += 1;
      }
    }
    assert.ok(count >= 30 * 49, `only ${count} files compared`); // 24 words × 2 recordings + the full test
  });
});
