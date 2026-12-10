import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MASTER30_LESSON_ARTICLES,
  articleForMaster30Lesson,
  normalizeMaster30LessonCode,
  primaryReportWikiTarget,
  resolveReviewRouteDestinations,
} from '../lib/grammar-checkup-review-links.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('K-D52-S025 Grammar Check-up review-route Wiki & quiz link resolution', () => {
  it('maps every MASTER30 lesson entry to an existing Grammar Wiki markdown article', () => {
    const entries = Object.entries(MASTER30_LESSON_ARTICLES);
    assert.ok(entries.length >= 25);
    for (const [code, entry] of entries) {
      const mdPath = join(REPO_ROOT, 'backend', 'content', entry.category, `${entry.slug}.md`);
      assert.ok(existsSync(mdPath), `${code} missing markdown file at ${mdPath}`);
    }
  });

  it('normalizes B4, B04, and M30-B17 tokens and rejects out-of-range codes', () => {
    assert.equal(normalizeMaster30LessonCode('B4'), 'B04');
    assert.equal(normalizeMaster30LessonCode('b14'), 'B14');
    assert.equal(normalizeMaster30LessonCode('M30-B17'), 'B17');
    assert.equal(normalizeMaster30LessonCode('B0'), null);
    assert.equal(normalizeMaster30LessonCode('B31'), null);
    assert.equal(normalizeMaster30LessonCode(''), null);
    assert.equal(articleForMaster30Lesson('B4')?.href, '/grammar/foundations/articles');
  });

  it('resolves specific Grammar Wiki article + quiz hub, and falls back to search when lessons lack direct articles', () => {
    const mapped = resolveReviewRouteDestinations({
      attribute_id: 'M04',
      title: 'Mạo từ',
      lesson_sources: 'B4, B17',
    });
    assert.equal(mapped.primaryWiki.href, '/grammar/foundations/articles');
    assert.equal(mapped.primaryWiki.matched, true);
    assert.equal(mapped.quiz.href, '/grammar/exercises');
    assert.equal(mapped.lessons[1].article?.href, '/grammar/sentence-structures/passive-voice');

    const checkpoint = resolveReviewRouteDestinations({
      attribute_id: 'M99',
      title: 'Cấu trúc bị động',
      lesson_sources: 'B07',
    });
    assert.equal(checkpoint.lessons[0].article, null);
    assert.equal(checkpoint.primaryWiki.href, '/grammar/search?q=C%E1%BA%A5u%20tr%C3%BAc%20b%E1%BB%8B%20%C4%91%E1%BB%99ng');
    assert.equal(checkpoint.quiz.href, '/grammar/exercises');

    assert.equal(primaryReportWikiTarget([]).href, '/grammar');
    assert.equal(
      primaryReportWikiTarget([{ attribute_id: 'M04', title: 'Bị động', lesson_sources: 'B17' }]).href,
      '/grammar/sentence-structures/passive-voice',
    );
  });
});
