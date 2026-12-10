import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { nextCuratedUnitHref, pickNextCuratedUnit } from '../lib/vocab-unit-next.mjs';

describe('K-D52-S053 pickNextCuratedUnit', () => {
  test('picks the next unit in pathway sequence and falls back to title_vi or display_headword', () => {
    const next = pickNextCuratedUnit('mitigate', {
      pathways: [
        {
          pathway_slug: 'env',
          units: [
            { sequence: 3, unit: { unit_slug: 'curtail', display_headword: 'curtail' } },
            { sequence: 1, unit: { unit_slug: 'mitigate', title_vi: 'Giảm nhẹ' } },
            { sequence: 2, unit: { unit_slug: 'alleviate', display_headword: 'alleviate', title_vi: 'Làm dịu vấn đề' } },
          ],
        },
      ],
      today: { discover: [{ unit_slug: 'other-unit', title_vi: 'Bài khác' }] },
    });

    assert.deepEqual(next, { unit_slug: 'alleviate', label: 'Làm dịu vấn đề' });
  });

  test('falls back to today recommendations, due, and discover when current unit is the last in pathway', () => {
    const next = pickNextCuratedUnit('alleviate', {
      pathways: [
        {
          pathway_slug: 'env',
          units: [
            { sequence: 1, unit: { unit_slug: 'mitigate', title_vi: 'Giảm nhẹ' } },
            { sequence: 2, unit: { unit_slug: 'alleviate', title_vi: 'Làm dịu' } },
          ],
        },
      ],
      today: {
        recommendations: [{ id: 'r1', unit: { unit_slug: 'alleviate', title_vi: 'Trùng bài hiện tại' } }],
        due: [{ dimension: 'usage_control', unit: { unit_slug: 'curtail', display_headword: 'curtail' } }],
        discover: [{ unit_slug: 'offset', title_vi: 'Bù đắp' }],
      },
    });

    assert.deepEqual(next, { unit_slug: 'curtail', label: 'curtail' });
    assert.equal(nextCuratedUnitHref(next), '/vocabulary/learn/curtail');
  });

  test('preserves recommendation_id from today.recommendations and builds ?recommendation= href', () => {
    const next = pickNextCuratedUnit('mitigate', {
      pathways: [],
      today: {
        recommendations: [
          { id: '11111111-1111-4111-8111-111111111111', unit: { unit_slug: 'curtail', title_vi: 'Cắt giảm' } },
        ],
      },
    });

    assert.deepEqual(next, {
      unit_slug: 'curtail',
      label: 'Cắt giảm',
      recommendation_id: '11111111-1111-4111-8111-111111111111',
    });
    assert.equal(
      nextCuratedUnitHref(next),
      '/vocabulary/learn/curtail?recommendation=11111111-1111-4111-8111-111111111111',
    );
  });

  test('returns null cleanly when payloads are empty or only contain currentSlug', () => {
    assert.equal(pickNextCuratedUnit('mitigate', {}), null);
    assert.equal(
      pickNextCuratedUnit('mitigate', {
        pathways: [{ units: [{ sequence: 1, unit: { unit_slug: 'mitigate' } }] }],
        today: { discover: [{ unit_slug: 'mitigate' }, { unit_slug: '' }] },
      }),
      null,
    );
  });
});
