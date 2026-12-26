import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  WEAK_WORD_AUDIO_UNAVAILABLE_COPY,
  parsePronunciationPayload,
  pickLocalSpeechVoice,
  resolvePronunciationSampleStartSeconds,
  resolveRefreshedQuestionAudioUrl,
  resolveWeakWordWindow,
} from '../lib/speaking-weak-word-playback.mjs';

const rawPayload = ({
  word = 'schedule',
  offset = 15_000_000,
  duration = 4_000_000,
  sampleMeta = undefined,
} = {}) => ({
  ...(sampleMeta ? { sample_meta: sampleMeta } : {}),
  NBest: [
    {
      Words: [
        { Word: 'my', Offset: 1_000_000, Duration: 2_000_000, PronunciationAssessment: { AccuracyScore: 95 } },
        {
          Word: word,
          ...(offset !== null ? { Offset: offset } : {}),
          ...(duration !== null ? { Duration: duration } : {}),
          PronunciationAssessment: { AccuracyScore: 48 },
        },
      ],
    },
  ],
});

describe('speaking-weak-word-playback — timestamp & window calculation', () => {
  test('uses pronunciation_sample_start_s + Offset / 1e7 when scope is segment', () => {
    const response = {
      pronunciation_sample_scope: 'segment',
      pronunciation_sample_start_s: 41.25,
      pronunciation_payload: rawPayload({ offset: 15_000_000, duration: 4_000_000 }),
    };

    const win = resolveWeakWordWindow(response, { word: 'schedule', word_index: 1 });
    assert.deepEqual(win, {
      startSeconds: 42.75,
      durationSeconds: 0.4,
      stopSeconds: 43.15,
    });
  });

  test('uses 0 + Offset / 1e7 when scope is full even if start_s is non-null', () => {
    const response = {
      pronunciation_sample_scope: 'full',
      pronunciation_sample_start_s: 41,
      pronunciation_payload: JSON.stringify(rawPayload({ offset: 25_000_000, duration: 5_000_000 })),
    };

    const win = resolveWeakWordWindow(response, { word: 'schedule', word_index: 1 });
    assert.deepEqual(win, {
      startSeconds: 2.5,
      durationSeconds: 0.5,
      stopSeconds: 3.0,
    });
  });

  test('supports Offset = 0 and falls back to 1.5s stop window when Duration is missing', () => {
    const response = {
      pronunciation_sample_scope: 'full',
      pronunciation_payload: rawPayload({ offset: 0, duration: null }),
    };

    const win = resolveWeakWordWindow(response, { word: 'schedule', word_index: 1 });
    assert.deepEqual(win, {
      startSeconds: 0,
      durationSeconds: null,
      stopSeconds: 1.5,
    });
  });

  test('clamps minimum playback stop window to 0.25s for very short word durations', () => {
    const response = {
      pronunciation_sample_scope: 'full',
      pronunciation_payload: rawPayload({ offset: 10_000_000, duration: 800_000 }),
    };

    const win = resolveWeakWordWindow(response, { word: 'schedule', word_index: 1 });
    assert.deepEqual(win, {
      startSeconds: 1,
      durationSeconds: 0.08,
      stopSeconds: 1.25,
    });
  });

  test('handles sample_meta.full_test_sample segment and full scopes, and hides unverified legacy cache', () => {
    const segResponse = {
      pronunciation_sample_scope: null,
      pronunciation_payload: rawPayload({
        offset: 5_000_000,
        duration: 3_000_000,
        sampleMeta: { full_test_sample: true, assessed_scope: 'segment', audio_start_s: 12.5 },
      }),
    };
    assert.deepEqual(resolveWeakWordWindow(segResponse, { word_index: 1 }), {
      startSeconds: 13,
      durationSeconds: 0.3,
      stopSeconds: 13.3,
    });

    const fullResponse = {
      pronunciation_sample_scope: null,
      pronunciation_payload: rawPayload({
        offset: 5_000_000,
        duration: 3_000_000,
        sampleMeta: { full_test_sample: true, assessed_scope: 'full' },
      }),
    };
    assert.deepEqual(resolveWeakWordWindow(fullResponse, { word_index: 1 }), {
      startSeconds: 0.5,
      durationSeconds: 0.3,
      stopSeconds: 0.8,
    });

    const unverifiedResponse = {
      pronunciation_sample_scope: 'full',
      pronunciation_payload: rawPayload({
        offset: 5_000_000,
        duration: 3_000_000,
        sampleMeta: { full_test_sample: true, assessed_scope: 'unverified' },
      }),
    };
    assert.equal(resolveWeakWordWindow(unverifiedResponse, { word_index: 1 }), null);

    const legacyNoAssessedScope = {
      pronunciation_payload: rawPayload({
        offset: 5_000_000,
        sampleMeta: { full_test_sample: true },
      }),
    };
    assert.equal(resolveWeakWordWindow(legacyNoAssessedScope, { word_index: 1 }), null);
  });

  test('returns null when Offset is missing, invalid, or scope is unverified/not_sampled', () => {
    assert.equal(
      resolveWeakWordWindow(
        { pronunciation_sample_scope: 'full', pronunciation_payload: rawPayload({ offset: null }) },
        { word_index: 1 },
      ),
      null,
    );
    assert.equal(
      resolveWeakWordWindow(
        { pronunciation_sample_scope: 'full', pronunciation_payload: rawPayload({ offset: -5 }) },
        { word_index: 1 },
      ),
      null,
    );
    assert.equal(
      resolveWeakWordWindow(
        { pronunciation_sample_scope: 'segment', pronunciation_sample_start_s: null, pronunciation_payload: rawPayload() },
        { word_index: 1 },
      ),
      null,
    );
    assert.equal(
      resolveWeakWordWindow(
        { pronunciation_sample_scope: 'not_sampled', pronunciation_payload: rawPayload() },
        { word_index: 1 },
      ),
      null,
    );
    assert.equal(
      resolveWeakWordWindow(
        { pronunciation_sample_scope: 'full', pronunciation_payload: rawPayload() },
        { word_index: 99 },
      ),
      null,
    );
    assert.equal(
      resolveWeakWordWindow(
        { pronunciation_sample_scope: null, duration_seconds: 60, pronunciation_payload: rawPayload() },
        { word_index: 1 },
        { questionPart: 2 },
      ),
      null,
    );
    assert.equal(
      resolvePronunciationSampleStartSeconds(
        { pronunciation_sample_scope: null, duration_seconds: 18, pronunciation_payload: rawPayload() },
        null,
        { questionPart: 1 },
      ),
      0,
    );
    // Defensive duration_seconds guard: startSeconds >= duration_seconds returns null.
    assert.equal(
      resolveWeakWordWindow(
        {
          pronunciation_sample_scope: 'segment',
          pronunciation_sample_start_s: 41,
          duration_seconds: 40,
          pronunciation_payload: rawPayload({ offset: 15_000_000, duration: 4_000_000 }),
        },
        { word_index: 1 },
      ),
      null,
    );
    assert.deepEqual(
      resolveWeakWordWindow(
        {
          pronunciation_sample_scope: 'segment',
          pronunciation_sample_start_s: 41,
          duration_seconds: 50,
          pronunciation_payload: rawPayload({ offset: 15_000_000, duration: 4_000_000 }),
        },
        { word_index: 1 },
      ),
      { startSeconds: 42.5, durationSeconds: 0.4, stopSeconds: 42.9 },
    );
  });

  test('parsePronunciationPayload rejects malformed/non-object payloads', () => {
    assert.equal(parsePronunciationPayload('not-json'), null);
    assert.equal(parsePronunciationPayload('[]'), null);
    assert.equal(parsePronunciationPayload(null), null);
    assert.deepEqual(parsePronunciationPayload('{"NBest":[]}'), { NBest: [] });
  });
});

describe('resolveRefreshedQuestionAudioUrl', () => {
  test('extracts safe signed URL matching question_id and rejects unsafe or missing entries', () => {
    const items = [
      { question_id: 'q1', url: 'javascript:alert(1)' },
      { question_id: 'q2', url: 'https://cdn.aver.test/q2.webm?token=fresh' },
    ];
    assert.equal(resolveRefreshedQuestionAudioUrl(items, 'q1'), '');
    assert.equal(resolveRefreshedQuestionAudioUrl(items, 'q2'), 'https://cdn.aver.test/q2.webm?token=fresh');
    assert.equal(resolveRefreshedQuestionAudioUrl(items, 'q3'), '');
    assert.equal(resolveRefreshedQuestionAudioUrl(null, 'q2'), '');
    assert.equal(
      WEAK_WORD_AUDIO_UNAVAILABLE_COPY,
      'Bản ghi không còn phát được (có thể đã xoá theo chính sách lưu trữ)',
    );
  });
});

describe('pickLocalSpeechVoice — on-device localService===true voice gate', () => {
  test('selects matching localService===true English voice and rejects remote or unknown-locality voices', () => {
    const remoteGb = { name: 'Cloud UK', lang: 'en-GB', localService: false, default: true };
    const unknownUs = { name: 'Unknown US', lang: 'en-US' };
    const stringTruthy = { name: 'Coerced US', lang: 'en-US', localService: 'true' };
    const localVi = { name: 'Local VI', lang: 'vi-VN', localService: true, default: true };

    assert.equal(pickLocalSpeechVoice([], 'en-GB'), null);
    assert.equal(pickLocalSpeechVoice(null, 'en-GB'), null);
    assert.equal(pickLocalSpeechVoice([remoteGb, unknownUs, stringTruthy, localVi], 'en-GB'), null);

    const localUs = { name: 'Local US', lang: 'en-US', localService: true, default: false };
    const localGb = { name: 'Local GB', lang: 'en_GB', localService: true, default: false };
    const localAu = { name: 'Local AU', lang: 'en-AU', localService: true, default: true };

    assert.equal(pickLocalSpeechVoice([remoteGb, localUs, localGb], 'en-GB'), localGb);
    assert.equal(pickLocalSpeechVoice([remoteGb, localGb, localUs], 'en-US'), localUs);
    assert.equal(pickLocalSpeechVoice([remoteGb, localUs], 'en-GB'), localUs);
    assert.equal(pickLocalSpeechVoice([remoteGb, localAu], 'en-GB'), localAu);
    assert.equal(pickLocalSpeechVoice([localUs, localGb]), localGb);
    assert.equal(pickLocalSpeechVoice([localGb, localUs], 'vi-VN'), null);
    assert.equal(pickLocalSpeechVoice([localGb, localUs], 'not a tag!'), null);
  });
});
