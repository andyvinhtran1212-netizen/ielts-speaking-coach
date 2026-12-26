import assert from 'node:assert/strict';
import test from 'node:test';

import { latestReleasedOverall } from '../lib/home-metrics.mjs';
import {
  MOCK_SKILL_ORDER,
  onlyBandedSkill,
  priorMockComparison,
  weakestSkill,
} from '../lib/mock-result-model.mjs';

test('weakestSkill — selects lowest banded skill and breaks ties in L-R-W-S order', () => {
  assert.deepEqual(MOCK_SKILL_ORDER, ['listening', 'reading', 'writing', 'speaking']);

  const readingWeak = weakestSkill(
    { listening: 6.5, reading: 5.5, writing: 6.0, speaking: 7.0 },
    null,
  );
  assert.deepEqual(readingWeak, {
    skill: 'reading',
    label: 'Reading',
    band: 5.5,
    bandText: '5.5',
    href: '/reading?hub=1',
  });

  // L-R tie -> Listening
  assert.equal(
    weakestSkill({ listening: 5.5, reading: 5.5, writing: 6.5, speaking: 7.0 })?.skill,
    'listening',
  );
  // R-W-S tie -> Reading
  assert.equal(
    weakestSkill({ listening: 7.0, reading: 6.0, writing: 6.0, speaking: 6.0 })?.skill,
    'reading',
  );
  // W-S tie -> Writing
  assert.equal(
    weakestSkill({ listening: 7.5, reading: 7.0, writing: 5.0, speaking: 5.0 })?.skill,
    'writing',
  );
  // Speaking strictly lowest -> Speaking
  const speakingWeak = weakestSkill({ listening: 7.0, reading: 6.5, writing: 6.0, speaking: 5.0 });
  assert.equal(speakingWeak?.skill, 'speaking');
  assert.equal(speakingWeak?.href, '/speaking');
});

test('weakestSkill — requires >= 2 eligible banded skills and honors assigned_skills subset', () => {
  // Single banded skill -> hidden
  assert.equal(weakestSkill({ writing: 5.5 }, null), null);
  assert.equal(weakestSkill({ listening: 6.0, reading: null, writing: '', speaking: undefined }), null);

  // Two skills with assigned_skills = null -> considers both
  const twoOpen = weakestSkill({ listening: 6.5, speaking: 5.5 }, null);
  assert.equal(twoOpen?.skill, 'speaking');
  assert.equal(twoOpen?.href, '/speaking');

  // Subset restricts out-of-scope skills even if lower
  const subset = weakestSkill(
    { listening: 4.5, reading: 6.5, writing: 5.5, speaking: 7.0 },
    ['reading', 'writing'],
  );
  assert.equal(subset?.skill, 'writing');
  assert.equal(subset?.href, '/writing/dashboard');

  // Subset leaving only 1 eligible banded skill -> hidden
  assert.equal(
    weakestSkill({ listening: 4.5, reading: 6.5 }, ['reading']),
    null,
  );
  assert.equal(
    weakestSkill({ listening: 4.5, reading: 6.5 }, []),
    null,
  );
});

test('latestReleasedOverall — excludes current sitting and future sittings when requested', () => {
  const sittings = [
    {
      sitting_id: 'sit-future',
      title: 'Đề tương lai',
      released: true,
      released_at: '2026-12-11T09:00:00Z',
      overall: 7.5,
      banded_skill_count: 4,
      overall_min_skills: 4,
    },
    {
      sitting_id: 'sit-cur',
      title: 'Đề hiện tại',
      released: true,
      released_at: '2026-12-10T09:00:00Z',
      overall: 6.5,
      banded_skill_count: 4,
      overall_min_skills: 4,
    },
    {
      sitting_id: 'sit-unready',
      title: 'Đề thiếu band',
      released: true,
      released_at: '2026-12-08T09:00:00Z',
      overall: 6.0,
      banded_skill_count: 3,
      overall_min_skills: 4,
    },
    {
      sitting_id: 'sit-prev',
      title: 'Đề 1',
      released: true,
      released_at: '2026-12-04T09:00:00Z',
      overall: 6.0,
      banded_skill_count: 4,
      overall_min_skills: 4,
    },
  ];

  // Without options, existing callers still pick the newest overall.
  assert.equal(latestReleasedOverall(sittings)?.sitting_id, 'sit-future');

  // Excluding current sitting + before current released_at picks sit-prev (skipping sit-unready).
  const prior = latestReleasedOverall(sittings, {
    excludeSittingId: 'sit-cur',
    beforeReleasedAt: '2026-12-10T09:00:00Z',
  });
  assert.equal(prior?.sitting_id, 'sit-prev');
});

test('priorMockComparison — neutral copy only when both sittings pass readiness', (t) => {
  const readyPrior = {
    sitting_id: 'sit-1',
    title: 'Đề Cambridge 18',
    released: true,
    released_at: '2026-12-04T09:00:00Z',
    overall: 6.0,
    banded_skill_count: 4,
    overall_min_skills: 4,
  };
  const currentOnly = {
    sitting_id: 'sit-2',
    title: 'Đề Cambridge 19',
    released: true,
    released_at: '2026-12-10T09:00:00Z',
    overall: 6.5,
    banded_skill_count: 4,
    overall_min_skills: 4,
  };
  const unreadyPrior = {
    ...readyPrior,
    sitting_id: 'sit-unready',
    banded_skill_count: 2,
  };

  const seenAt = (t, iso, releasedAt = readyPrior.released_at) => {
    t.mock.method(Date, 'now', () => Date.parse(iso));
    const seen = priorMockComparison({
      sittings: { sittings: [currentOnly, { ...readyPrior, released_at: releasedAt }] },
      currentSittingId: 'sit-2',
      currentReleasedAt: '2027-02-10T09:00:00Z',
      currentOverall: 6.5,
      currentOverallReady: true,
    });
    t.mock.restoreAll();
    return seen;
  };
  const ok = seenAt(t, '2026-12-10T09:00:00Z');
  assert.equal(ok?.priorSittingId, 'sit-1');
  assert.equal(ok?.text, 'Lần trước (Đề Cambridge 18, 04/12): Band 6.0 · Lần này: Band 6.5');
  // Item 1073: another year is named, and the day is Vietnam's.
  assert.equal(seenAt(t, '2027-01-01T00:10:00+07:00')?.priorDate, '04/12/2026');
  assert.equal(seenAt(t, '2027-01-01T00:40:00+07:00', '2026-12-31T17:30:00Z')?.priorDate, '01/01');
  assert.equal(seenAt(t, '2026-12-31T23:40:00+07:00', '2026-12-31T16:30:00Z')?.priorDate, '31/12');
  assert.equal(/tiến bộ/i.test(ok?.text || ''), false);

  // Current not ready -> null
  assert.equal(
    priorMockComparison({
      sittings: { sittings: [readyPrior] },
      currentSittingId: 'sit-2',
      currentReleasedAt: '2026-12-10T09:00:00Z',
      currentOverall: 6.5,
      currentOverallReady: false,
    }),
    null,
  );

  // Only current sitting present -> excluded -> null
  assert.equal(
    priorMockComparison({
      sittings: { sittings: [currentOnly] },
      currentSittingId: 'sit-2',
      currentReleasedAt: '2026-12-10T09:00:00Z',
      currentOverall: 6.5,
      currentOverallReady: true,
    }),
    null,
  );

  // Prior sitting not mockOverallReady -> null
  assert.equal(
    priorMockComparison({
      sittings: { sittings: [currentOnly, unreadyPrior] },
      currentSittingId: 'sit-2',
      currentReleasedAt: '2026-12-10T09:00:00Z',
      currentOverall: 6.5,
      currentOverallReady: true,
    }),
    null,
  );
});

test('onlyBandedSkill — exactly one band among the assigned skills, with its hub', () => {
  assert.deepEqual(onlyBandedSkill({ listening: 4.5, reading: 6 }, ['reading']), {
    skill: 'reading', label: 'Reading', href: '/reading?hub=1',
  });
  assert.equal(onlyBandedSkill({ listening: 4.5, reading: 6 }), null);
  assert.equal(onlyBandedSkill({ reading: 6 }, ['listening']), null);
  assert.equal(onlyBandedSkill({ overall: 6, reading: '' }), null);
  assert.equal(onlyBandedSkill(null), null);
});
