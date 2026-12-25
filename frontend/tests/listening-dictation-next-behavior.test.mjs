import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  dictationBack, dictationParams, dictationReceiptKey, dictationRendererHref, dictationRequestId,
  formatDictationTime, isDictationCanonicalMismatch, isMissingReceipt, normalizeDictationAttempt,
  normalizeDictationAttemptReport, normalizeDictationBundle, normalizeDictationGrade, normalizeDictationReceipt,
  normalizeDictationReport, reconcileDictationReceiptWithAttempt, topDictationWords,
} from '../lib/listening-dictation-controller.mjs';
import { CORE_PLAYER_AFFINITY_POLICY, resolveCorePlayerAdmission } from '../lib/core-player-affinity.mjs';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT = readFileSync(path.join(FRONTEND, 'app', '(authed-listening-dictation)', 'listening', 'dictation', 'session', 'listening-dictation-session.tsx'), 'utf8');
const LAYOUT = readFileSync(path.join(FRONTEND, 'app', '(authed-listening-dictation)', 'layout.tsx'), 'utf8');
const CSS = readFileSync(path.join(FRONTEND, 'public', 'css', 'listening-dictation-next.css'), 'utf8');

const bundle = () => ({
  id: 'test-1', test_id: 'LIS-1', title: '<img src=x onerror=alert(1)>',
  audio_url: 'https://audio.test/file.mp3', audio_duration_seconds: 90,
  sections: [{ section_num: 2, title: '<b>Section</b>', cue_start: 12,
    sentences: [' Hello there. ', 'Second sentence.'],
    timings: [{ start: 12, end: 15 }, { start: 15, end: 15 }],
    hints: [['Brighton'], ['']],
  }],
});

describe('native Listening Dictation model', () => {
  test('parses stable route identity and rejects malformed section', () => {
    assert.deepEqual(dictationParams('?test_id=t%2F1&section=2'), { testId: 't/1', section: 2 });
    assert.throws(() => dictationParams('?section=2'), /missing-dictation-test/);
    assert.throws(() => dictationParams('?test_id=t&section=0'), /invalid-dictation-section/);
  });

  test('keeps the list it was opened from, and only that', () => {
    for (const from of ['full', 'mini', 'drill']) {
      assert.deepEqual(dictationParams(`?test_id=t&from=${from}`), { testId: 't', section: null, from });
    }
    for (const query of ['from=mock', 'from=https://evil.test', 'from=', 'from=mini&from=mini', 'from=full&from=drill']) {
      assert.deepEqual(dictationParams(`?test_id=t&${query}`), { testId: 't', section: null });
    }
    assert.equal(dictationRendererHref('next', '?test_id=t&section=2&from=mini'), '/listening/dictation/session?test_id=t&section=2&from=mini');
    assert.equal(dictationRendererHref('next', '?test_id=t&section=3&from=elsewhere'), '/listening/dictation/session?test_id=t&section=3');
    assert.deepEqual(['full', 'mini', 'drill', 'elsewhere', null].map((from) => dictationBack({ from }).href),
      ['/listening/tests', '/listening/mini-test', '/listening/skills', '/listening', '/listening']);
    assert.equal(dictationBack({ from: 'mini', classItem: 'c1' }).href, '/course/assigned');
    assert.equal(resolveCorePlayerAdmission('listening_dictation', { test_id: 't', from: 'drill' }), '/listening/dictation/session?test_id=t&from=drill');
  });

  test('normalizes authored text as data, safe audio and exact timing windows', () => {
    const normalized = normalizeDictationBundle(bundle());
    assert.equal(normalized.title, '<img src=x onerror=alert(1)>');
    assert.equal(normalized.sections[0].title, '<b>Section</b>');
    assert.deepEqual(normalized.sections[0].timings, [{ start: 12, end: 15 }, null]);
    assert.deepEqual(normalized.sections[0].hints, [['Brighton'], []]);
    assert.throws(() => normalizeDictationBundle({ ...bundle(), audio_url: 'javascript:alert(1)' }), /invalid-dictation-audio/);
    assert.throws(() => normalizeDictationBundle({ ...bundle(), sections: [] }), /empty-dictation-sections/);
  });

  test('normalizes canonical in-progress attempts and stable renderer URLs', () => {
    const attempt = normalizeDictationAttempt({ attempt: {
      attempt_id: 'a1', test_id: 't1', section_num: 2, status: 'in_progress',
      renderer_affinity: 'next', started_at: '2026-08-18T00:00:00Z',
      units: [{ text: 'Hello there.', start: 12, end: 15, hints: ['Brighton'] }],
      answers: [{ sentence_idx: 0, user_transcript: 'hello', score: 1,
        correct_words: 1, total_words: 1, diff: [] }],
    } });
    assert.equal(attempt.answers[0].user_text, 'hello');
    assert.deepEqual(attempt.units[0], {
      text: 'Hello there.', timing: { start: 12, end: 15 }, hints: ['Brighton'],
    });
    assert.equal(normalizeDictationAttempt({ attempt: null }), null);
    assert.equal(dictationRendererHref('legacy', '?test_id=t%2F1&section=2'),
      '/pages/listening-test-dictation.html?test_id=t%2F1&section=2');
    assert.throws(() => dictationRendererHref('other', '?test_id=t'), /invalid-dictation-renderer/);
  });

  test('rejects malformed grade and canonical receipt responses', () => {
    const grade = normalizeDictationGrade({ score: .75, is_correct: false, correct_words: 3, total_words: 4, diff: [{ op: 'wrong', actual: '<x>', expected: 'word' }, { op: 'invented' }] });
    assert.equal(grade.diff.length, 1);
    assert.equal(grade.diff[0].actual, '<x>');
    assert.throws(() => normalizeDictationGrade({ score: 2, correct_words: 0, total_words: 0, diff: [] }), /invalid-dictation-score/);

    const report = normalizeDictationReport({ session_id: 's1', client_request_id: 'req-1', total_sentences: 2, correct_count: 1, accuracy: .5, total_words: 8, correct_words: 4, results: [] }, 'req-1');
    assert.equal(report.session_id, 's1');
    assert.throws(() => normalizeDictationReport({ ...report, client_request_id: 'other' }, 'req-1'), /invalid-dictation-receipt/);

    const backfilled = normalizeDictationAttemptReport({ ...report, attempt_id: 'attempt-1', client_request_id: null }, 'attempt-1');
    assert.equal(backfilled.attempt_id, 'attempt-1');
    assert.throws(() => normalizeDictationAttemptReport({ ...backfilled, attempt_id: 'attempt-2' }, 'attempt-1'), /invalid-dictation-attempt-receipt/);
    assert.throws(() => normalizeDictationAttemptReport({ ...backfilled, attempt_id: null }, 'attempt-1'), /invalid-dictation-attempt-receipt/);
  });

  test('scopes pending receipts to exact account/test/section identity', () => {
    const identity = { accountId: 'u1', testId: 't1', sectionNum: 2 };
    const stored = { requestId: '550e8400-e29b-41d4-a716-446655440000', createdAt: '2026-08-15T00:00:00Z', ...identity, submission: { answer: 1 }, localResults: [{ score: .8 }], localReport: { accuracy: .8 } };
    assert.equal(dictationReceiptKey('u1', 't1', 2), 'av:dictation:v1:u1:t1:2');
    assert.equal(normalizeDictationReceipt(stored, identity).requestId, stored.requestId);
    assert.equal(normalizeDictationReceipt(stored, identity).localReport.accuracy, .8);
    assert.equal(normalizeDictationReceipt(stored, { ...identity, accountId: 'u2' }), null);
    assert.equal(isMissingReceipt({ status: 404 }), true);
    assert.equal(isMissingReceipt(new Error('HTTP 503')), false);
  });

  test('rebuilds a rejected completion receipt from the canonical attempt', () => {
    const attempt = normalizeDictationAttempt({ attempt: {
      attempt_id: 'a1', test_id: 't1', section_num: 2, status: 'in_progress',
      renderer_affinity: 'next', started_at: '2026-08-18T00:00:00Z',
      units: [{ text: 'First.' }, { text: 'Second.' }],
      answers: [
        { sentence_idx: 0, user_transcript: 'First.', score: 1, correct_words: 1,
          total_words: 1, diff: [], listen_count: 2, time_seconds: 8 },
        { sentence_idx: 1, user_transcript: 'Second.', score: 1, correct_words: 1,
          total_words: 1, diff: [], listen_count: 3, time_seconds: 9 },
      ],
    } });
    const receipt = {
      requestId: '550e8400-e29b-41d4-a716-446655440000', accountId: 'u1',
      testId: 't1', sectionNum: 2, createdAt: '2026-08-18T00:00:00Z',
      submission: { attempt_id: 'a1', test_id: 't1', section_num: 2,
        sentences: [{ sentence_idx: 0, user_transcript: 'First.', listen_count: 99, time_seconds: 8 }],
      },
      localResults: [], localReport: null,
    };
    const recovered = reconcileDictationReceiptWithAttempt(receipt, attempt);
    assert.deepEqual(recovered.submission.sentences, [
      { sentence_idx: 0, user_transcript: 'First.', listen_count: 2, time_seconds: 8 },
      { sentence_idx: 1, user_transcript: 'Second.', listen_count: 3, time_seconds: 9 },
    ]);
    assert.equal(receipt.submission.sentences[0].listen_count, 99);
    assert.equal(reconcileDictationReceiptWithAttempt(receipt, { ...attempt, answers: [] }), null);
    assert.equal(isDictationCanonicalMismatch({ status: 409,
      message: 'Tiến độ canonical không khớp payload hoàn tất.' }), true);
    assert.equal(isDictationCanonicalMismatch({ status: 409,
      detail: 'Tiến độ vừa thay đổi ở phiên khác; hãy tải lại rồi hoàn tất lại.' }), true);
    assert.equal(isDictationCanonicalMismatch({ status: 503,
      message: 'Tiến độ canonical không khớp payload hoàn tất.' }), false);
    assert.equal(isDictationCanonicalMismatch({ status: 409,
      message: 'Nội dung gửi lại không khớp với lần nộp đầu tiên.' }), false);
  });

  test('generates a secure v4 receipt without randomUUID on the Safari floor', () => {
    const fallbackCrypto = {
      getRandomValues(bytes) {
        for (let index = 0; index < bytes.length; index += 1) bytes[index] = index;
        return bytes;
      },
    };
    const requestId = dictationRequestId(fallbackCrypto);
    assert.equal(requestId, '00010203-0405-4607-8809-0a0b0c0d0e0f');
    assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.throws(() => dictationRequestId({}), /dictation-secure-random-unavailable/);
  });

  test('sorts useful error trends and formats durations truthfully', () => {
    assert.deepEqual(topDictationWords({ brighton: 2, address: 3, '': 8, bad: -1 }), [{ word: 'address', count: 3 }, { word: 'brighton', count: 2 }]);
    assert.equal(formatDictationTime(125), '2 phút 5 giây');
    assert.equal(formatDictationTime(null), '—');
    assert.equal(formatDictationTime(-1), '—');
  });
});

describe('native Listening Dictation ownership', () => {
  test('stable Next route owns fresh admission after the core cutover', () => {
    const policy = CORE_PLAYER_AFFINITY_POLICY.surfaces.listening_dictation;
    assert.equal(policy.next.path, '/listening/dictation/session');
    assert.equal(policy.next.route_ready, true);
    assert.equal(policy.admit_new, 'next');
  });

  test('renders authored content through React and owns the full workflow', () => {
    assert.doesNotMatch(CLIENT, /dangerouslySetInnerHTML|innerHTML/);
    assert.match(CLIENT, /dictation\/attempts\/in-progress/);
    assert.match(CLIENT, /\/renderer-affinity/);
    assert.match(CLIENT, /\/sentences\/\$\{sentenceIndex\}/);
    assert.match(CLIENT, /attempt_id:\s*attempt\.attempt_id/);
    assert.match(CLIENT, /setAnswer\(restored\[selectedIndex\]\?\.user_text \|\| ''\)/);
    assert.match(CLIENT, /sentences:\s*canonicalAttempt\.units\.map/);
    assert.match(CLIENT, /dictation\/session\/by-request/);
    assert.match(CLIENT, /normalizeDictationReceiptReport\(payload, receipt, false\)/);
    assert.match(CLIENT, /client_request_id/);
    assert.match(CLIENT, /localStorage\.setItem/);
    assert.match(CLIENT, /Gửi lại và xác nhận/);
    assert.match(CLIENT, /dictation\/flag/);
    assert.match(CLIENT, /audio-player/);
    assert.doesNotMatch(CLIENT, /crypto\.randomUUID\(\)/);
    assert.match(CLIENT, /const canRestartSection = saveState === 'saved'/);
    assert.match(CLIENT, /disabled=\{!canRestartSection \|\|/);
    assert.match(CLIENT, /if \(!canRestartSection\) return; clearReceipt/);
  });

  test('loads the audio component and responsive token-only route CSS', () => {
    assert.match(LAYOUT, /audio-player\.js/);
    assert.match(LAYOUT, /listening-dictation-next\.css/);
    assert.match(CSS, /@media \(max-width: 780px\)/);
    assert.doesNotMatch(CSS, /#[0-9a-f]{3,8}\b/i);
  });
});
