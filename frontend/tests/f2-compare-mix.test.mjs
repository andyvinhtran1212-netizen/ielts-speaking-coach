/**
 * F2 PR-2 (FE) — compare + mix. Pure assemble-logic (real merge + overall
 * recompute) + static wiring sentinels (no jsdom; zero-dep node:test).
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assembleComposed, overallFromPicks, roundHalf, MIX_CRITERIA }
  from '../js/instructor-compose-util.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const front = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');


// ── helpers ───────────────────────────────────────────────────────────

function crit(key, v, band) {
  return { title: `T-${key}`, explanation: `exp-${key}-v${v}`, feedback: `${key}-v${v}`, bandScore: band };
}
function fj(v, bands) {
  const [tr, cc, lr, gra] = bands;
  return {
    overallBandScore: 6.0, overallBandScoreSummary: `summary-v${v}`,
    keyTakeaways: { strengths: [`s-v${v}`], areasForImprovement: ['a'] },
    criteriaFeedback: {
      mainCriterion: crit('mainCriterion', v, tr),
      coherenceCohesion: crit('coherenceCohesion', v, cc),
      lexicalResource: crit('lexicalResource', v, lr),
      grammaticalRange: crit('grammaticalRange', v, gra),
    },
    mistakeAnalysis: [], improvedEssay: `improved-v${v}`,
  };
}
const VERSIONS = { 1: fj(1, [6, 6, 6, 6]), 2: fj(2, [7, 7, 7, 7]) };


// ── pure assemble-logic ───────────────────────────────────────────────

describe('assembleComposed — per-criterion mix', () => {
  test('each criterion takes the WHOLE sub-object from ONE picked version', () => {
    const out = assembleComposed(VERSIONS, 2, {
      mainCriterion: 2, coherenceCohesion: 2, lexicalResource: 2, grammaticalRange: 1,
    });
    const gra = out.criteriaFeedback.grammaticalRange;
    assert.equal(gra.bandScore, 6);          // band from v1
    assert.equal(gra.feedback, 'grammaticalRange-v1');   // …and feedback from the SAME version
    assert.equal(gra.explanation, 'exp-grammaticalRange-v1');
    const tr = out.criteriaFeedback.mainCriterion;
    assert.equal(tr.bandScore, 7);
    assert.equal(tr.feedback, 'mainCriterion-v2');
  });

  test('overall is recomputed (IELTS round of mean of 4 picks), not any source overall', () => {
    const out = assembleComposed(VERSIONS, 2, {
      mainCriterion: 2, coherenceCohesion: 2, lexicalResource: 2, grammaticalRange: 1,
    });
    // mean(7,7,7,6) = 6.75 → round-half-up → 7.0 (≠ v1's 6.0 or any stored overall)
    assert.equal(out.overallBandScore, 7.0);
  });

  test('non-criteria content is base-derived (from base_version)', () => {
    const out = assembleComposed(VERSIONS, 1, {
      mainCriterion: 2, coherenceCohesion: 2, lexicalResource: 2, grammaticalRange: 2,
    });
    assert.equal(out.improvedEssay, 'improved-v1');           // base = v1
    assert.equal(out.overallBandScoreSummary, 'summary-v1');
    assert.equal(out.overallBandScore, 7.0);                  // mean(7,7,7,7)=7.0
  });

  test('does not mutate the source version objects', () => {
    const snapshot = JSON.stringify(VERSIONS);
    assembleComposed(VERSIONS, 1, {
      mainCriterion: 2, coherenceCohesion: 1, lexicalResource: 2, grammaticalRange: 1,
    });
    assert.equal(JSON.stringify(VERSIONS), snapshot);
  });

  test('throws on a pick outside the supplied versions', () => {
    assert.throws(() => assembleComposed(VERSIONS, 2, {
      mainCriterion: 9, coherenceCohesion: 2, lexicalResource: 2, grammaticalRange: 1,
    }));
  });
});

describe('overall rounding (IELTS round-half-up)', () => {
  test('roundHalf / overallFromPicks', () => {
    assert.equal(roundHalf(6.75), 7.0);
    assert.equal(roundHalf(6.25), 6.5);
    assert.equal(overallFromPicks([6, 6, 6, 7]), 6.5);   // mean 6.25 → 6.5
    assert.equal(overallFromPicks([7, 7, 7, 6]), 7.0);   // mean 6.75 → 7.0
  });
  test('the 4 criteria keys are the canonical set', () => {
    assert.deepEqual(MIX_CRITERIA,
      ['mainCriterion', 'coherenceCohesion', 'lexicalResource', 'grammaticalRange']);
  });
});


// ── static wiring sentinels ───────────────────────────────────────────

describe('instructor-compose.js — wiring', () => {
  const CTRL = front('js', 'instructor-compose.js');

  test('all backend calls go through window.api + IMP (no raw fetch to backend)', () => {
    assert.match(CTRL, /_api\s*=\s*window\.api/);
    assert.match(CTRL, /function IMP\(/);
    assert.match(CTRL, /api\.get\(\s*['"]\/instructor\/essays\//);
    assert.match(CTRL, /api\.post\(\s*['"]\/instructor\/essays\//);
    // No raw fetch() to the API at all — that path caused the CORS/404 incident.
    assert.doesNotMatch(CTRL, /\bfetch\s*\(/);
  });

  test('reuses window.WritingRenderers (does NOT rebuild the renderer)', () => {
    assert.match(CTRL, /window\.WritingRenderers/);
    assert.match(CTRL, /SECTION_RENDERERS/);
    assert.match(CTRL, /SECTION_KEYS/);
    // imports the shared pure assemble util (no inline re-implementation)
    assert.match(CTRL, /from '\.\/instructor-compose-util\.js'/);
  });

  test('previews from the canonical full feedback payload when available', () => {
    assert.match(CTRL, /v\.feedback_json\s*\|\|\s*v/);
  });

  test('budget pre-disable: Commit disabled when can_compose is false', () => {
    assert.match(CTRL, /can_compose/);
    assert.match(CTRL, /cm-commit['"]\)\.disabled\s*=\s*true/);
  });

  test('preview overall uses the 4 picks (overallFromPicks), not a source overall', () => {
    assert.match(CTRL, /overallFromPicks\(pickedBands\)/);
  });
});

describe('compare.html + grade.html entry', () => {
  const PAGE = front('pages', 'instructor', 'compare.html');
  const GRADE_JS = front('js', 'instructor-grade.js');

  test('compare.html loads the shared renderers + the compose module', () => {
    assert.match(PAGE, /writing-renderers\.js/);
    assert.match(PAGE, /writing-renderers\.css/);
    assert.match(PAGE, /instructor-compose\.js/);
    assert.match(PAGE, /\/js\/api\.js/);
  });

  test('grade.html entry shows only when ≥2 live versions', () => {
    assert.match(GRADE_JS, /live_count\)\s*\|\|\s*0/);
    assert.match(GRADE_JS, /liveCount\s*>=\s*2/);
    assert.match(GRADE_JS, /\/instructor\/compare\?essay_id=/);
  });
});

describe('Mục 775 (D-967) — numbered argument masking parity with backend _without_stale_claim', () => {
  const CASES_775 = JSON.parse(
    readFileSync(
      join(__dirname, '..', '..', 'backend', 'tests', 'fixtures', 'writing_argument_numbered_cases.json'),
      'utf8',
    ),
  );
  const KNOWN_KHO_155 = new Set(['Điểm tổng thể: 6.0.', 'Điểm số 6.']);

  function runSummary(sentence) {
    // Recomputed overall = 8.0 so every score in the fixture (all <= 6.5) is stale.
    const base = {
      overallBandScore: 5.5,
      overallBandScoreSummary: sentence,
      bandTrajectoryAnalysis: null,
      criteriaFeedback: {
        mainCriterion: { bandScore: 8, feedback: 'ok' },
        coherenceCohesion: { bandScore: 8, feedback: 'ok' },
        lexicalResource: { bandScore: 8, feedback: 'ok' },
        grammaticalRange: { bandScore: 8, feedback: 'ok' },
      },
    };
    const out = assembleComposed({ 1: base }, 1, {
      mainCriterion: 1,
      coherenceCohesion: 1,
      lexicalResource: 1,
      grammaticalRange: 1,
    });
    return out.overallBandScoreSummary;
  }

  test('keeps all 9 numbered argument sentences', () => {
    assert.equal(CASES_775.keep.length, 9);
    for (const sentence of CASES_775.keep) {
      assert.equal(runSummary(sentence), sentence, `expected keep: ${sentence}`);
    }
  });

  test('drops score sentences (25 dropped, 2 known kho 155 exceptions unchanged)', () => {
    assert.equal(CASES_775.drop.length, 27);
    for (const sentence of CASES_775.drop) {
      const actual = runSummary(sentence);
      if (KNOWN_KHO_155.has(sentence)) {
        assert.equal(actual, sentence, `known kho 155 exception: ${sentence}`);
      } else {
        assert.notEqual(actual, sentence, `expected dropped: ${sentence}`);
        assert.match(actual, /^Bài viết đạt band 8\.0\./, `expected rewritten summary for: ${sentence}`);
      }
    }
  });

  test('drops extra score-leakage forms (6.5đ, 6đ, 6½, missing space, count-unit/suffix traps)', () => {
    const mustDrop = [
      'Luận điểm 1 được 6.5đ.',
      'Luận điểm 1 tốt, bài được 6đ.',
      'Luận điểm 1 được 6½.',
      'Luận điểm 1 tốt,6.5.',
      'Luận điểm 1 tốt, bài đạt 6.5 lần này.',
      'Luận điểm 1 được 6.5 từ giám khảo.',
      'Luận điểm 1 tốt, bài đạt 6 lần này.',
      'Luận điểm 1 được 6.5điểm.',
      'Luận điểm 1 được 6điểm.',
      'Luận điểm 1 đạt 6band.',
      'Luận điểm 1 được 6 từ giám khảo.',
      'Luận điểm 1 được 6 từ cô.',
      'Luận điểm 1 đạt 6 lần đầu.',
      'Luận điểm 1 được 6r.',
    ];
    for (const sentence of mustDrop) {
      const actual = runSummary(sentence);
      assert.notEqual(actual, sentence, `expected dropped: ${sentence}`);
      assert.match(actual, /^Bài viết đạt band 8\.0\./, `expected rewritten summary for: ${sentence}`);
    }
    assert.equal(runSummary('Luận điểm 1 có 6đoạn.'), 'Luận điểm 1 có 6đoạn.');
    assert.equal(runSummary('Luận điểm 1 lặp 2 lần.'), 'Luận điểm 1 lặp 2 lần.');
    assert.equal(runSummary('Luận điểm 1 chỉ có 6 từ nối.'), 'Luận điểm 1 chỉ có 6 từ nối.');
    assert.equal(runSummary('Luận điểm 1 dùng 5 từ vựng tốt.'), 'Luận điểm 1 dùng 5 từ vựng tốt.');
    assert.equal(runSummary('Luận điểm 1 lặp 3 lần.'), 'Luận điểm 1 lặp 3 lần.');
  });
});
