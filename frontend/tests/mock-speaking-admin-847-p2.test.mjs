// Mục 847 (D-1075) PR 2 — Speaking topic selection validation in mock-exam-org-model.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCreateBody,
  buildPatchBody,
  formFromExam,
  normalizeOrgExam,
  validateSpeakingTopicSelection,
} from '../lib/mock-exam-org-model.mjs';

describe('mock-exam-org-model Speaking paper selection (Mục 847 PR 2)', () => {
  test('allows empty Speaking selection during early draft save', () => {
    const form = formFromExam(null);
    assert.deepEqual(validateSpeakingTopicSelection(form), { ok: true, value: null });
    const built = buildCreateBody({ ...form, title: 'Draft 1' }, 'KT1');
    assert.equal(built.ok, true);
    assert.equal('speaking_topic_set' in built.value, false);
  });

  test('rejects duplicate Part 1 and partial Speaking selections', () => {
    const base = { ...formFromExam(null), title: 'Mock 1', skills: ['speaking'] };
    const dup = buildCreateBody({ ...base, speakingPart1Ids: ['t1', 't1', 't2'], speakingPart2Id: 'p2', speakingPart3Id: 'p3' }, 'KT1');
    assert.equal(dup.ok, false);
    assert.match(dup.error, /khác nhau/);

    const partial = buildCreateBody({ ...base, speakingPart1Ids: ['t1', 't2', ''], speakingPart2Id: '', speakingPart3Id: '' }, 'KT1');
    assert.equal(partial.ok, false);
  });

  test('builds valid speaking_topic_set payload and roundtrips through normalizeOrgExam', () => {
    const form = {
      ...formFromExam(null),
      title: 'Mock Speaking',
      skills: ['speaking'],
      speakingPart1Ids: ['t1', 't2', 't3'],
      speakingPart2Id: 'p2',
      speakingPart3Id: 'p3',
    };
    const built = buildCreateBody(form, 'KT1');
    assert.equal(built.ok, true);
    assert.deepEqual(built.value.speaking_topic_set, {
      part1: [{ topic_id: 't1' }, { topic_id: 't2' }, { topic_id: 't3' }],
      part2: { topic_id: 'p2' },
      part3: { topic_id: 'p3' },
    });

    const exam = normalizeOrgExam({
      id: 'ex-1',
      title: 'Mock Speaking',
      status: 'draft',
      active_section: 'not_started',
      skills: ['speaking'],
      speaking_topic_set: {
        part1: [
          { topic_id: 't1', title: 'Home' },
          { topic_id: 't2', title: 'Work' },
          { topic_id: 't3', title: 'Travel' },
        ],
        part2: { topic_id: 'p2', title: 'Trip' },
        part3: { topic_id: 'p3', title: 'Trip' },
      },
    });
    assert.equal(exam.hasSpeakingPaper, true);
    assert.deepEqual(exam.speakingPaper.part1Ids, ['t1', 't2', 't3']);
    assert.equal(exam.speakingPaper.part2Id, 'p2');
    assert.equal(exam.speakingPaper.part3Id, 'p3');
  });

  test('a saved Speaking paper cannot be silently cleared', () => {
    const exam = normalizeOrgExam({
      id: 'ex-1', title: 'Mock Speaking', status: 'draft', active_section: 'not_started', skills: ['speaking'],
      speaking_topic_set: {
        part1: [{ topic_id: 't1' }, { topic_id: 't2' }, { topic_id: 't3' }],
        part2: { topic_id: 'p2' }, part3: { topic_id: 'p3' },
      },
    });
    const form = formFromExam(exam);
    assert.deepEqual(buildPatchBody(form, exam, null), { ok: true, value: {} });
    const cleared = buildPatchBody({ ...form, speakingPart1Ids: ['', '', ''], speakingPart2Id: '', speakingPart3Id: '' }, exam, null);
    assert.equal(cleared.ok, false);
    assert.match(cleared.error, /Không thể bỏ đề Speaking/);
  });
});
