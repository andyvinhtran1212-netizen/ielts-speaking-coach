import assert from 'node:assert/strict';
import { test } from 'node:test';

import { overallLine, skillBandLine } from '../lib/band-display-model.mjs';

const four = (bands) => ['listening', 'reading', 'writing', 'speaking'].map((skill, i) => ({ skill, band: bands[i] }));

test('writing shows a band only for a delivered essay with a valid band', () => {
  assert.deepEqual(skillBandLine('writing', { status: 'delivered', overall_band_score: 6.5 }), { kind: 'band', value: 6.5 });
  assert.equal(skillBandLine('writing', { status: 'grading', overall_band_score: 6.5 }).text, 'Chưa có bài đã chấm');
  assert.equal(skillBandLine('writing', { status: 'delivered', overall_band_score: 6.3 }).kind, 'missing');
  assert.equal(skillBandLine('writing', null).kind, 'missing');
});

test('speaking needs a graded session band', () => {
  assert.deepEqual(skillBandLine('speaking', { band: 7 }), { kind: 'band', value: 7 });
  assert.equal(skillBandLine('speaking', {}).text, 'Chưa có buổi đã chấm');
});

test('listening/reading: band only for a full 40-question test; short tests show correct of total', () => {
  assert.deepEqual(skillBandLine('listening', { band: 7.5, correct: 33, total: 40 }), { kind: 'band', value: 7.5 });
  const partial = skillBandLine('reading', { band: 5, correct: 8, total: 10 });
  assert.equal(partial.text, 'Đúng 8 trên 10 câu');
  assert.match(skillBandLine('reading', { correct: 0, total: 0 }).text, /Cần ít nhất một đề đủ 40 câu để có band Reading/);
  for (const bad of [{ correct: 0, total: 0 }, { correct: 9, total: 3 }, {}]) {
    assert.notEqual(skillBandLine('listening', bad).kind, 'partial');
  }
});

test('Overall: assigned mock with four banded skills', () => {
  const r = { is_assigned: true, assigned_skills: null, skills: four([7, 6.5, 6, 6.5]), overall_readiness: { banded_skill_count: 4, overall_min_skills: 4 } };
  assert.deepEqual(overallLine(r), { kind: 'band', value: 6.5 });
  assert.deepEqual(overallLine({ ...r, assigned_skills: ['listening', 'reading', 'writing', 'speaking'] }), { kind: 'band', value: 6.5 });
});

test('Overall: pending skills are named, in fixed order', () => {
  const r = { is_assigned: true, skills: four([7, null, 6, null]), overall_readiness: { banded_skill_count: 2, overall_min_skills: 4 } };
  const line = overallLine(r);
  assert.equal(line.kind, 'pending');
  assert.deepEqual(line.skills, ['reading', 'speaking']);
  assert.equal(line.text, 'Chưa có Overall: còn chờ chấm Reading, Speaking');
});

test('Overall: fewer than four assigned skills, unassigned, mini and single-skill never get a line', () => {
  const skills = four([7, 7, 7, 7]);
  assert.equal(overallLine({ is_assigned: true, assigned_skills: ['listening', 'reading'], skills }), null);
  assert.equal(overallLine({ is_assigned: false, skills, overall: 7 }), null);
  assert.equal(overallLine({ is_assigned: true, test_kind: 'mini', skills, overall: 7 }), null);
  assert.equal(overallLine({ is_assigned: true, test_kind: 'full_skill', skills, overall: 7 }), null);
  assert.equal(overallLine(undefined), null);
});

test('Overall: readiness below the minimum never shows a number, and no value is NaN', () => {
  const r = { is_assigned: true, skills: four([7, 7, 7, 7]), overall_readiness: { banded_skill_count: 3, overall_min_skills: 4 } };
  assert.equal(overallLine(r).kind, 'pending');
  const text = JSON.stringify(overallLine({ is_assigned: true, skills: four([Number.NaN, 7, 7, 7]) }));
  assert.doesNotMatch(text, /NaN|null,/);
});

test('Overall: a backend overall that is not a half band is recomputed', () => {
  const r = { is_assigned: true, skills: four([6, 6, 7, 7]), overall: 6.3, overall_readiness: { banded_skill_count: 4, overall_min_skills: 4 } };
  assert.deepEqual(overallLine(r), { kind: 'band', value: 6.5 });
});

test('Overall: four bands without the backend readiness stay pending, never a number', () => {
  const skills = four([7, 7, 7, 7]);
  for (const readiness of [undefined, null, {}, { banded_skill_count: 4 }, { overall_min_skills: 4 },
    { banded_skill_count: 3, overall_min_skills: 4 }, { banded_skill_count: 4, overall_min_skills: 2 }, 'ready']) {
    const line = overallLine({ is_assigned: true, overall: 7, skills, overall_readiness: readiness });
    assert.equal(line.kind, 'pending', JSON.stringify(readiness));
    assert.deepEqual(line.skills, []);
    assert.match(line.text, /^Chưa có Overall/);
  }
});
