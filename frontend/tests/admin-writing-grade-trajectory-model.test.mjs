import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  analysisEditorKind,
  analysisFormFields,
  analysisFormValues,
  applyAnalysisFormEdit,
  applyHumanCriterionBands,
  restoreTrajectoryText,
  trajectoryTextEdited,
  trajectoryTextLocked,
} from '../lib/admin-writing-grade-model.mjs';

const KEY = 'trajectory';

function trajectory(overrides = {}) {
  return {
    current_band: 6.5,
    average_last_5: 6.1,
    trend: 'improving',
    criteria_breakdown: [{ criterion: 'TR', avg: 6 }],
    trend_explanation: 'Band tăng đều.',
    next_target: 'Đạt 7.0.',
    model_note: 'keep-me',
    ...overrides,
  };
}

function feedback(overrides = {}) {
  return {
    overallBandScore: 6.5,
    criteriaFeedback: {
      mainCriterion: { title: 'TR', explanation: '', feedback: '', bandScore: 7 },
      coherenceCohesion: { title: 'CC', explanation: '', feedback: '', bandScore: 6 },
      lexicalResource: { title: 'LR', explanation: '', feedback: '', bandScore: 7 },
      grammaticalRange: { title: 'GR', explanation: '', feedback: '', bandScore: 6 },
    },
    bandTrajectoryAnalysis: trajectory(),
    ...overrides,
  };
}

describe('WR-GRADE-TRAJECTORY-TEXT-1 form', () => {
  test('only trend_explanation and next_target are editable; null keeps JSON', () => {
    assert.equal(analysisEditorKind(KEY, trajectory()), 'form');
    assert.equal(analysisEditorKind(KEY, null), null);
    assert.equal(analysisEditorKind(KEY, { ...trajectory(), next_target: 7 }), null);
    assert.deepEqual(analysisFormFields(KEY, trajectory()).map((field) => field.key), ['trend_explanation', 'next_target']);
  });

  test('no edit → same object; an edit changes only that text, numbers stay', () => {
    const value = trajectory();
    assert.equal(applyAnalysisFormEdit(KEY, value, analysisFormValues(KEY, value)).value, value);
    const result = applyAnalysisFormEdit(KEY, value, { ...analysisFormValues(KEY, value), next_target: ' Đạt 7.5. ', current_band: 9 });
    assert.deepEqual(result.value, trajectory({ next_target: 'Đạt 7.5.' }));
  });
});

describe('trajectoryTextLocked', () => {
  test('open when current_band equals the overall and no band changed', () => {
    assert.equal(trajectoryTextLocked(feedback(), feedback()), false);
  });

  test('(a) loaded current_band differs from the loaded overall → locked at once', () => {
    const loaded = feedback({ bandTrajectoryAnalysis: trajectory({ current_band: 6 }) });
    assert.equal(trajectoryTextLocked(loaded, loaded), true);
    const missing = feedback({ bandTrajectoryAnalysis: trajectory({ current_band: undefined }) });
    assert.equal(trajectoryTextLocked(missing, missing), true);
  });

  test('(b) changing one criterion band (and so the overall) in the session locks', () => {
    const loaded = feedback();
    const changed = applyHumanCriterionBands(loaded, { mainCriterion: '8', coherenceCohesion: '6', lexicalResource: '7', grammaticalRange: '6' });
    assert.equal(trajectoryTextLocked(changed, loaded), true);
    const sameOverall = applyHumanCriterionBands(loaded, { mainCriterion: '6', coherenceCohesion: '7', lexicalResource: '7', grammaticalRange: '6' });
    assert.equal(sameOverall.overallBandScore, 6.5);
    assert.equal(trajectoryTextLocked(sameOverall, loaded), true, 'a criterion band changed even if overall did not');
    assert.equal(trajectoryTextLocked(feedback({ overallBandScore: 7 }), loaded), true);
  });

  test('(c) the overall sent differs from the one the 4 criteria give → locked', () => {
    const loaded = feedback({ overallBandScore: 7, bandTrajectoryAnalysis: trajectory({ current_band: 7 }) });
    assert.equal(trajectoryTextLocked(loaded, loaded), true);
  });
});

describe('WR-GRADE-TRAJECTORY-TEXT-1 draft text vs loaded text', () => {
  test('edited only when trend_explanation or next_target differ from the loaded feedback', () => {
    const loaded = feedback();
    assert.equal(trajectoryTextEdited(feedback(), loaded), false);
    assert.equal(trajectoryTextEdited(feedback({ bandTrajectoryAnalysis: trajectory({ average_last_5: 9 }) }), loaded), false);
    assert.equal(trajectoryTextEdited(feedback({ bandTrajectoryAnalysis: trajectory({ next_target: 'Khác.' }) }), loaded), true);
    assert.equal(trajectoryTextEdited(feedback({ bandTrajectoryAnalysis: null }), loaded), false);
  });

  test('restore puts the loaded text back, removes a key the loaded data lacked, keeps the rest', () => {
    const loaded = feedback({ bandTrajectoryAnalysis: trajectory({ next_target: undefined }) });
    delete loaded.bandTrajectoryAnalysis.next_target;
    const current = feedback({ overallBandScore: 7, bandTrajectoryAnalysis: trajectory({ trend_explanation: 'Sửa.', next_target: 'Mới.' }) });
    const restored = restoreTrajectoryText(current, loaded);
    assert.equal(restored.overallBandScore, 7);
    assert.equal(restored.bandTrajectoryAnalysis.trend_explanation, 'Band tăng đều.');
    assert.equal('next_target' in restored.bandTrajectoryAnalysis, false);
    assert.equal(restored.bandTrajectoryAnalysis.model_note, 'keep-me');
    const unchanged = feedback();
    assert.equal(restoreTrajectoryText(unchanged, feedback()), unchanged);
  });
});
