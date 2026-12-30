import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSessionResult,
  grammarPracticeIndex,
  grammarResources,
  parseFeedback,
  reliabilityNote,
  safeMediaUrl,
  topFixes,
  transcriptSegments,
} from '../lib/speaking-session-result-model.mjs';

const question = (id, text = `Question ${id}`) => ({ id, question_text: text });
const response = (questionId, feedback, extra = {}) => ({
  id: `r-${questionId}`,
  question_id: questionId,
  grading_status: 'completed',
  feedback,
  ...extra,
});

describe('native session-result view model — canonical truth', () => {
  test('session aggregate columns win over stale response feedback', () => {
    const view = buildSessionResult({
      id: 's1',
      status: 'completed',
      overall_band: 7,
      band_fc: 7.5,
      band_lr: 7,
      band_gra: 6.5,
      band_p: 7,
      questions: [question('q1')],
      responses: [response('q1', {
        band_fc: 4, band_lr: 4, band_gra: 4, band_p: 4,
      })],
    });
    assert.equal(view.overall, 7);
    assert.deepEqual(view.bands, { fc: 7.5, lr: 7, gra: 6.5, p: 7 });
  });

  test('a deliberate canonical null is not filled from raw response feedback', () => {
    const view = buildSessionResult({
      id: 's1', status: 'completed', overall_band: 6.5,
      band_fc: 7, band_lr: 6.5, band_gra: 6, band_p: null,
      questions: [question('q1')],
      responses: [response('q1', { band_fc: 5, band_lr: 5, band_gra: 5, band_p: 8 })],
    });
    assert.deepEqual(view.bands, { fc: 7, lr: 6.5, gra: 6, p: null });
  });

  test('does not fabricate overall score for an unfinished session', () => {
    const view = buildSessionResult({
      id: 's1',
      status: 'in_progress',
      overall_band: null,
      questions: [question('q1')],
      responses: [response('q1', { band_fc: 8, band_lr: 8, band_gra: 8, band_p: 8 })],
    });
    assert.equal(view.isCompleted, false);
    assert.equal(view.overall, null);
    assert.deepEqual(view.bands, { fc: null, lr: null, gra: null, p: null });
  });

  test('class-assignment results return to canonical My Class context', () => {
    const classView = buildSessionResult({
      id: 'class-session', status: 'completed', class_assignment_item_id: 'item-1',
      class_task: { item_id: 'item-1', title: 'Course 3 · Buổi 3 · Part 1' },
      questions: [], responses: [],
    });
    assert.equal(classView.returnHref, '/course/assigned');
    assert.equal(classView.returnLabel, 'Về lớp học');
    assert.equal(classView.contextLabel, 'Bài tập theo buổi');

    const freeView = buildSessionResult({
      id: 'free-session', status: 'completed', questions: [], responses: [],
    });
    assert.equal(freeView.returnHref, '/speaking');
    assert.equal(freeView.contextLabel, 'Speaking');
  });

  test('completed legacy rows can fall back per criterion without replacing canonical overall', () => {
    const view = buildSessionResult({
      id: 'legacy',
      status: 'completed',
      overall_band: 6,
      questions: [question('q1')],
      responses: [response('q1', { band_fc: 6.2, band_lr: 5.8, band_gra: 5.4 })],
    });
    assert.equal(view.overall, 6);
    assert.deepEqual(view.bands, { fc: 6, lr: 6, gra: 5.5, p: null });
  });

  test('legacy aggregate and per-question pill prefer persisted final pronunciation band', () => {
    const view = buildSessionResult({
      id: 'legacy-p', status: 'completed', overall_band: 6.5,
      questions: [question('q1')],
      responses: [response('q1', {
        band_fc: 6, band_lr: 6, band_gra: 6, band_p: 4,
      }, { final_band_p: 7 })],
    });
    assert.equal(view.bands.p, 7);
    assert.deepEqual(
      view.cards[0].bandPills.find((pill) => pill.key === 'p'),
      { key: 'p', label: 'P', value: 7 },
    );
  });

  test('legacy fallback requires every persisted response to be graded successfully', () => {
    const view = buildSessionResult({
      id: 'legacy-partial', status: 'completed', overall_band: null,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { band_fc: 8, band_lr: 8, band_gra: 8, band_p: 8 }),
        response('q2', { _failed: true }, { grading_status: 'failed' }),
      ],
    });
    assert.deepEqual(view.bands, { fc: null, lr: null, gra: null, p: null });
  });

  test('sealed mock receipts are not rendered as unanswered questions', () => {
    const view = buildSessionResult({
      id: 'sealed',
      sitting_id: 'sit-1',
      status: 'submitted',
      questions: [question('q1')],
      responses: [],
      response_receipts: [{ id: 'r1', question_id: 'q1' }],
    });
    assert.equal(view.isSealed, true);
    assert.deepEqual(view.cards, []);
  });

  test('explicit backend seal truth works without receipt-shape inference', () => {
    const view = buildSessionResult({
      id: 'sealed', sitting_id: 'sit-1', results_sealed: true,
      status: 'submitted', questions: [question('q1')], responses: [],
    });
    assert.equal(view.isSealed, true);
    assert.deepEqual(view.cards, []);
  });

  test('dedicated audio lookup wins over authenticated session playback links', () => {
    const view = buildSessionResult({
      id: 's1', status: 'completed', questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { strengths: [] }, { audio_url: 'https://old/q1' }),
        response('q2', { strengths: [] }, { audio_url: 'https://old/q2' }),
      ],
    }, null, [{ question_id: 'q1', url: 'https://signed/q1' }]);
    assert.equal(view.cards[0].audioUrl, 'https://signed/q1');
    assert.equal(view.cards[1].audioUrl, 'https://old/q2');
  });

  test('audio lookup failure is distinct from an answer without a recording', () => {
    const session = {
      id: 's1', status: 'completed', questions: [question('q1'), question('q2')],
      responses: [
        response('q1', {}, { audio_url: null, audio_lookup_failed: true }),
        response('q2', {}, { audio_url: null, audio_lookup_failed: false }),
      ],
    };
    const unavailable = buildSessionResult(session);
    assert.equal(unavailable.cards[0].audioLookupFailed, true);
    assert.equal(unavailable.cards[1].audioLookupFailed, false);
    const recovered = buildSessionResult(session, null, [{ question_id: 'q1', url: 'https://signed/q1' }]);
    assert.equal(recovered.cards[0].audioLookupFailed, false);
    assert.equal(recovered.cards[0].audioUrl, 'https://signed/q1');
  });

  test('Part 2 review keeps the complete cue card beside score and feedback', () => {
    const view = buildSessionResult({
      id: 'p2', status: 'completed', questions: [{
        id: 'q1', question_text: 'Describe a journey.',
        cue_card_bullets: ['when you went', 'who you went with'],
        cue_card_reflection: 'and explain why you remember it.',
      }],
      responses: [response('q1', { strengths: ['Clear story'] })],
    });
    assert.deepEqual(view.cards[0].cueBullets, ['when you went', 'who you went with']);
    assert.equal(view.cards[0].cueReflection, 'and explain why you remember it.');
  });

  test('media URL allowlist blocks executable schemes', () => {
    assert.equal(safeMediaUrl('javascript:alert(1)'), '');
    assert.equal(safeMediaUrl('data:text/html,boom'), '');
    assert.equal(safeMediaUrl('https://cdn.example/audio.webm'), 'https://cdn.example/audio.webm');
    assert.equal(safeMediaUrl('/audio/local.webm'), '/audio/local.webm');
  });
});

describe('native session-result view model — persisted feedback', () => {
  test('parses object/string feedback and rejects malformed/non-object shapes', () => {
    assert.deepEqual(parseFeedback({ strengths: ['x'] }), { strengths: ['x'] });
    assert.deepEqual(parseFeedback('{"strengths":["x"]}'), { strengths: ['x'] });
    assert.equal(parseFeedback('{broken'), null);
    assert.equal(parseFeedback('[1,2]'), null);
  });

  test('preserves positional highlights and skips overlapping or invalid spans', () => {
    const segments = transcriptSegments('I go school.', {
      errors: [
        { transcript_offset_start: 2, transcript_offset_end: 4, suggestion: 'went' },
        { transcript_offset_start: 3, transcript_offset_end: 8, suggestion: 'overlap' },
        { transcript_offset_start: -1, transcript_offset_end: 99, suggestion: 'invalid' },
      ],
    });
    assert.deepEqual(segments.map(({ kind, text }) => ({ kind, text })), [
      { kind: 'text', text: 'I ' },
      { kind: 'error', text: 'go' },
      { kind: 'text', text: ' school.' },
    ]);
  });

  test('failed persisted row remains a grading failure even when diagnostic feedback exists', () => {
    const view = buildSessionResult({
      id: 's1', status: 'completed', questions: [question('q1')],
      responses: [response('q1', { _failed: true, _reason: 'provider' }, {
        grading_status: 'failed', transcript: 'saved transcript',
      })],
    });
    assert.equal(view.cards[0].gradingFailed, true);
    assert.match(view.cards[0].statusMessage, /gặp lỗi/);
    assert.equal(view.cards[0].transcript[0].text, 'saved transcript');
  });

  test('practice card uses pronunciation-adjusted per-response band and coaching fields', () => {
    const view = buildSessionResult({
      id: 's1', status: 'completed', overall_band: 6,
      questions: [question('q1')],
      responses: [response('q1', {
        overall_band: 5.5,
        strengths: ['Clear idea'],
        grammar_issues: ['Missing article'],
        vocabulary_issues: ['Use a precise noun'],
        sample_answer: 'Sample',
      }, { final_overall_band: 6 })],
    });
    assert.equal(view.isPractice, true);
    assert.equal(view.cards[0].bandPills[0].value, 6);
    assert.deepEqual(view.improvements, ['Missing article', 'Use a precise noun']);
    assert.match(view.takeaway, /ngữ pháp/);
  });

  test('unfinished practice session does not synthesize a whole-session takeaway', () => {
    const view = buildSessionResult({
      id: 's1', status: 'in_progress', questions: [question('q1')],
      responses: [response('q1', { grammar_issues: ['Missing article'] })],
    });
    assert.equal(view.isPractice, true);
    assert.equal(view.takeaway, '');
  });
});

describe('native session-result grammar resources', () => {
  test('canonical persisted recommendation wins and is deduped', () => {
    const rec = {
      issue: 'Missing article', slug: 'articles', category: 'foundations',
      title: 'Articles', anchor: 'rules', rec_id: 'rec-1',
    };
    const responses = [
      response('q1', { grammar_recommendations: [rec], grammar_issues: ['present simple'] }),
      response('q2', { grammar_recommendations: [rec] }),
    ];
    const resources = grammarResources(responses, null);
    assert.equal(resources.length, 1);
    assert.equal(resources[0].source, 'canonical');
    assert.equal(resources[0].recId, 'rec-1');
    assert.equal(resources[0].anchor, 'rules');
  });

  test('keyword matching remains an explicit fallback only when backend recs are absent', () => {
    const resources = grammarResources([
      response('q1', { grammar_issues: ['Present perfect usage is incorrect'] }),
    ], null);
    assert.equal(resources[0].slug, 'present-perfect');
    assert.equal(resources[0].source, 'fallback');
  });

  test('malformed canonical recommendations suppress client keyword guessing', () => {
    const resources = grammarResources([
      response('q1', {
        grammar_issues: ['Present perfect usage is incorrect'],
        grammar_recommendations: [{ issue: 'x', slug: 'unknown-without-category' }],
      }),
    ], null);
    assert.deepEqual(resources, []);
  });
});

describe('native session-result view model — R3 top fixes', () => {
  const practice = (extra = {}) => ({ grammar_issues: [], vocabulary_issues: [], ...extra });
  const completed = (responses, extra = {}) => buildSessionResult({
    id: 's1',
    status: 'completed',
    overall_band: 6,
    questions: responses.map((_, index) => question(`q${index + 1}`)),
    responses,
    ...extra,
  });

  test('a correction repeated in two practice answers ranks first and keeps its explanation', () => {
    const fixes = topFixes([
      response('q1', practice({
        grammar_issues: ['Thiếu mạo từ'],
        corrections: [{ original: 'I go there yesterday', corrected: 'I went there yesterday', explanation: 'Quá khứ đơn' }],
      })),
      response('q2', practice({
        vocabulary_issues: ['Lặp từ "good"'],
        corrections: [{ original: 'i go  there yesterday', corrected: 'I went there yesterday ', explanation: '' }],
      })),
    ]);
    assert.deepEqual(fixes[0], {
      text: 'I go there yesterday → I went there yesterday',
      detail: 'Quá khứ đơn',
      count: 2,
    });
    assert.deepEqual(fixes.slice(1).map((fix) => fix.text), ['Thiếu mạo từ', 'Lặp từ "good"']);
  });

  test('equal answer counts tie-break correction > grammar > vocabulary > improvements', () => {
    const fixes = topFixes([
      response('q1', practice({
        improvements: ['Nói dài hơn'],
        vocabulary_issues: ['Từ vựng đơn giản'],
        grammar_issues: ['Sai thì'],
        corrections: [{ original: 'a', corrected: 'b' }],
      })),
    ]);
    assert.deepEqual(fixes.map((fix) => fix.text), ['a → b', 'Sai thì', 'Từ vựng đơn giản']);
    assert.ok(fixes.every((fix) => fix.count === 1 && !('detail' in fix)));
  });

  test('same source and count tie-break by first position in question then array order', () => {
    const fixes = topFixes([
      response('q1', practice({ grammar_issues: ['B', 'A'] })),
      response('q2', practice({ grammar_issues: ['C', 'D'] })),
    ]);
    assert.deepEqual(fixes.map((fix) => fix.text), ['B', 'A', 'C']);
  });

  test('a repeat inside one answer counts once; text shared across sources takes the best priority', () => {
    const fixes = topFixes([
      response('q1', practice({ grammar_issues: ['X', 'x'], improvements: ['Y'] })),
      response('q2', { improvements: ['Y', 'Z'] }),
      response('q3', practice({ vocabulary_issues: ['Z'], grammar_issues: ['Z '] })),
    ]);
    // Z appears as a grammar issue in q3, so it outranks Y (improvements only).
    assert.deepEqual(fixes, [
      { text: 'Z', count: 2 },
      { text: 'Y', count: 2 },
      { text: 'X', count: 1 },
    ]);
  });

  test('test mode with only improvements still yields fixes', () => {
    const view = completed([
      response('q1', { band_fc: 6, improvements: ['Mở rộng ý', 'Dùng từ nối'] }),
      response('q2', { band_fc: 6, improvements: ['Dùng từ nối'] }),
    ], { mode: 'test_part' });
    assert.equal(view.isPractice, false);
    assert.deepEqual(view.topFixes, [
      { text: 'Dùng từ nối', count: 2 },
      { text: 'Mở rộng ý', count: 1 },
    ]);
  });

  test('fewer than three items shows what exists; no items yields []', () => {
    assert.deepEqual(topFixes([response('q1', practice({ grammar_issues: ['Only'] }))]), [
      { text: 'Only', count: 1 },
    ]);
    assert.deepEqual(completed([response('q1', practice({ strengths: ['Tốt'] }))]).topFixes, []);
    assert.deepEqual(topFixes([]), []);
  });

  test('never more than three', () => {
    const fixes = topFixes([response('q1', practice({ grammar_issues: ['1', '2', '3', '4', '5'] }))]);
    assert.deepEqual(fixes.map((fix) => fix.text), ['1', '2', '3']);
  });

  test('unfinished or sealed sessions yield no fixes', () => {
    const responses = [response('q1', practice({ grammar_issues: ['Sai thì'] }))];
    assert.deepEqual(completed(responses, { status: 'in_progress' }).topFixes, []);
    assert.deepEqual(completed(responses, { results_sealed: true }).topFixes, []);
    assert.equal(completed(responses).topFixes.length, 1);
  });

  test('failed and unparseable responses are skipped', () => {
    const fixes = topFixes([
      response('q1', { _failed: true, improvements: ['Từ phản hồi lỗi'] }),
      response('q2', '{not json'),
      response('q3', { improvements: ['Từ status failed'] }, { grading_status: 'failed' }),
      response('q4', JSON.stringify({ improvements: ['Hợp lệ'] })),
    ]);
    assert.deepEqual(fixes, [{ text: 'Hợp lệ', count: 1 }]);
  });

  test('NFD and NFC spellings of the same Vietnamese text merge', () => {
    const nfc = 'Phát âm đuôi -ed';
    const nfd = nfc.normalize('NFD');
    assert.notEqual(nfc, nfd);
    const fixes = topFixes([
      response('q1', { improvements: [nfd] }),
      response('q2', { improvements: [`  ${nfc.toUpperCase()}`] }),
    ]);
    assert.deepEqual(fixes, [{ text: nfc, count: 2 }]);
  });

  test('corrections missing original or corrected are ignored', () => {
    assert.deepEqual(topFixes([response('q1', practice({
      corrections: [{ original: 'a', corrected: '' }, { corrected: 'b' }, null],
    }))]), []);
  });
});

describe('native session-result view model — reliability note', () => {
  const LOW = 'Âm thanh ghi âm có chất lượng hạn chế — điểm số và nhận xét lần này chỉ mang tính tham khảo. '
    + 'Hãy thử ghi âm lại ở nơi yên tĩnh hơn hoặc nói to và rõ hơn để nhận được đánh giá chính xác hơn.';
  const MEDIUM = 'Một số phần nhận xét có thể cần xem như gợi ý tham khảo — chất lượng âm thanh hoặc tốc độ nói '
    + 'có thể ảnh hưởng nhẹ đến độ chính xác của đánh giá.';
  const r = (extra) => response('q', {}, extra);

  test('low beats medium and high', () => {
    assert.deepEqual(
      reliabilityNote([r({ score_confidence: 'high' }), r({ score_confidence: 'low' }), r({ score_confidence: 'medium' })]),
      { level: 'low', message: LOW },
    );
  });

  test('medium beats high', () => {
    assert.deepEqual(
      reliabilityNote([r({ score_confidence: 'high' }), r({ score_confidence: 'medium' })]),
      { level: 'medium', message: MEDIUM },
    );
  });

  test('all high, missing or unknown values give null', () => {
    assert.equal(reliabilityNote([r({ score_confidence: 'high' })]), null);
    assert.equal(reliabilityNote([r({})]), null);
    assert.equal(reliabilityNote([r({ score_confidence: 'constructor' })]), null);
    assert.equal(reliabilityNote([]), null);
  });

  test('assessment_confidence is the fallback when score_confidence is empty', () => {
    assert.equal(reliabilityNote([r({ score_confidence: null, assessment_confidence: 'low' })]).level, 'low');
    assert.equal(reliabilityNote([r({ score_confidence: '', assessment_confidence: 'medium' })]).level, 'medium');
    assert.equal(reliabilityNote([r({ score_confidence: 'high', assessment_confidence: 'low' })]), null);
  });

  test('wording matches the practice.js reliability copy verbatim', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../public/js/practice.js', import.meta.url), 'utf8');
    const start = source.indexOf('function _nativeReliabilityView');
    const body = source.slice(start, source.indexOf('\n  }\n', start));
    const joined = [...body.matchAll(/'([^']*)'/g)].map((m) => m[1]).join('');
    assert.ok(joined.includes(LOW), 'low copy drifted from practice.js');
    assert.ok(joined.includes(MEDIUM), 'medium copy drifted from practice.js');
  });

  test('buildSessionResult exposes the note and drops it for sealed sessions', () => {
    const session = {
      id: 's1', status: 'completed', questions: [question('q1')],
      responses: [response('q1', {}, { score_confidence: 'medium' })],
    };
    assert.equal(buildSessionResult(session).reliabilityNote.level, 'medium');
    assert.equal(buildSessionResult({ ...session, results_sealed: true }).reliabilityNote, null);
  });
});

describe('partial grading notice (tính trên x/y câu)', () => {
  test('surfaces x/y graded notice for completed partial 1/5 session with overall band', () => {
    const questions = ['q1', 'q2', 'q3', 'q4', 'q5'].map((id) => question(id));
    const view = buildSessionResult({
      id: 's-partial-1',
      status: 'completed',
      overall_band: 6,
      questions,
      responses: [response('q1', { overall_band: 6 }, { overall_band: 6 })],
    });
    assert.equal(view.partialGrading?.graded, 1);
    assert.equal(view.partialGrading?.total, 5);
    assert.match(view.partialGrading?.notice || '', /tính trên 1\/5 câu/);
  });

  test('omits "tính trên x/y câu" when session is incomplete or overall_band is null', () => {
    const questions = ['q1', 'q2', 'q3'].map((id) => question(id));
    const inProgress = buildSessionResult({
      id: 's-partial-ip',
      status: 'in_progress',
      overall_band: null,
      questions,
      responses: [response('q1', { overall_band: 6 }, { overall_band: 6 })],
    });
    assert.equal(inProgress.partialGrading?.graded, 1);
    assert.equal(inProgress.partialGrading?.notice, 'Phiên này mới chấm 1/3 câu.');

    const noOverall = buildSessionResult({
      id: 's-partial-null',
      status: 'completed',
      overall_band: null,
      questions,
      responses: [response('q1', { overall_band: 6 }, { overall_band: 6 })],
    });
    assert.equal(noOverall.partialGrading?.notice, 'Phiên này mới chấm 1/3 câu.');
  });

  test('excludes failed, metadata-only (null band), and pending rows from graded count', () => {
    const questions = ['q1', 'q2', 'q3', 'q4', 'q5'].map((id) => question(id));
    const view = buildSessionResult({
      id: 's-partial-2',
      status: 'completed',
      overall_band: 6,
      questions,
      responses: [
        response('q1', { overall_band: 6 }, { overall_band: 6 }),
        response('q2', { _failed: true }, { grading_status: 'failed', overall_band: null }),
        response('q3', { model_used: null, prompt_version: 'speaking-v4', overall_band: 6 }, { overall_band: null }),
        response('q4', {}, { grading_status: 'pending', overall_band: null }),
        response('q5', { overall_band: 6 }, { overall_band: 6 }),
      ],
    });
    assert.equal(view.partialGrading?.graded, 2);
    assert.equal(view.partialGrading?.total, 5);
    assert.match(view.partialGrading?.notice || '', /tính trên 2\/5 câu/);
  });

  test('omits "điểm đang tính trên x/y câu" when an unlisted missing-status row still contributes a band', () => {
    const view = buildSessionResult({
      id: 's-unlisted-band',
      status: 'completed',
      overall_band: 7,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { overall_band: 5 }, { grading_status: 'completed', overall_band: 5 }),
        response('q2', { overall_band: 9 }, { grading_status: null, overall_band: 9 }),
      ],
    });
    assert.equal(view.partialGrading?.graded, 1);
    assert.equal(view.partialGrading?.total, 2);
    assert.equal(view.partialGrading?.notice, 'Phiên này mới chấm 1/2 câu.');
    assert.doesNotMatch(view.partialGrading?.notice || '', /tính trên/);
  });

  test('omits "điểm đang tính trên x/y câu" when aggregate contributors diverge from counted rows (cases a/b/c)', () => {
    // Case (a): completed response q3 whose question_id is absent from session.questions still contributes to overall_band.
    const unlistedQuestionView = buildSessionResult({
      id: 's-case-a',
      status: 'completed',
      overall_band: 7,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { overall_band: 5 }, { overall_band: 5 }),
        response('q3-orphan', { overall_band: 9 }, { overall_band: 9 }),
      ],
    });
    assert.equal(unlistedQuestionView.partialGrading?.graded, 1);
    assert.equal(unlistedQuestionView.partialGrading?.total, 2);
    assert.equal(unlistedQuestionView.partialGrading?.notice, 'Phiên này mới chấm 1/2 câu.');

    // Case (b): _failed feedback carrying a criterion band still contributes in sessions.py even with overall_band: null.
    const failedWithCriterionView = buildSessionResult({
      id: 's-case-b',
      status: 'completed',
      overall_band: 7,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { overall_band: 5, band_fc: 5 }, { overall_band: 5 }),
        response('q2', { _failed: true, band_fc: 9 }, { grading_status: 'failed', overall_band: null }),
      ],
    });
    assert.equal(failedWithCriterionView.partialGrading?.graded, 1);
    assert.equal(failedWithCriterionView.partialGrading?.notice, 'Phiên này mới chấm 1/2 câu.');

    // Case (c): mixed criterion-scored row and overall-only row — sessions.py scores only the criterion row.
    const mixedCritAndOverallView = buildSessionResult({
      id: 's-case-c',
      status: 'completed',
      overall_band: 6.5,
      questions: [question('q1'), question('q2'), question('q3')],
      responses: [
        response('q1', { band_fc: 6.5 }, { overall_band: 6.5 }),
        response('q2', { overall_band: 6.0 }, { overall_band: 6.0 }),
      ],
    });
    assert.equal(mixedCritAndOverallView.partialGrading?.graded, 2);
    assert.equal(mixedCritAndOverallView.partialGrading?.total, 3);
    assert.equal(mixedCritAndOverallView.partialGrading?.notice, 'Phiên này mới chấm 2/3 câu.');
  });

  test('case (d): final_band_p without valid feedback dict is ignored by sessions.py and keeps exact denominator', () => {
    const view = buildSessionResult({
      id: 's-case-d',
      status: 'completed',
      overall_band: 6,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { overall_band: 6 }, { overall_band: 6 }),
        response('q2', null, { grading_status: 'failed', overall_band: null, final_band_p: 7 }),
      ],
    });
    assert.equal(view.partialGrading?.graded, 1);
    assert.equal(view.partialGrading?.total, 2);
    assert.match(view.partialGrading?.notice || '', /tính trên 1\/2 câu/);
  });

  test('round 5 parity: handles uncertain numbers, non-string array feedback, Python NaN JSON, and {} vs "{}"', () => {
    const casesExpectShortNotice = [
      // band_fc: true (Python float(True) === 1.0)
      { q2Feedback: { band_fc: true }, q2Extra: { grading_status: 'failed', overall_band: null } },
      // band_fc: "1_0" (Python float("1_0") === 10.0)
      { q2Feedback: { band_fc: '1_0' }, q2Extra: { grading_status: 'failed', overall_band: null } },
      // band_fc: [9] (JS Number([9]) === 9, Python raises TypeError)
      { q2Feedback: { band_fc: [9] }, q2Extra: { grading_status: 'failed', overall_band: null } },
      // band_fc: "0x9" (JS Number("0x9") === 9, Python raises ValueError)
      { q2Feedback: { band_fc: '0x9' }, q2Extra: { grading_status: 'failed', overall_band: null } },
      // non-JSON Python bare NaN string (Python json.loads extracts band_fc: 6)
      { q2Feedback: '{"band_fc": 6, "x": NaN}', q2Extra: { grading_status: 'failed', overall_band: null } },
      // JSON string "{}" is truthy in Python so final_band_p: 7 enters p_vals
      { q2Feedback: '{}', q2Extra: { grading_status: 'failed', overall_band: null, final_band_p: 7 } },
      // R6 BOM parity: Python float() rejects \uFEFF (leading, trailing, or standalone) unlike JS trim()
      { q2Feedback: { band_fc: '\ufeff6.5' }, q2Extra: { grading_status: 'failed', overall_band: null } },
      { q2Feedback: { band_fc: '6.5\ufeff' }, q2Extra: { grading_status: 'failed', overall_band: null } },
      { q2Feedback: { band_fc: '\ufeff' }, q2Extra: { grading_status: 'failed', overall_band: null } },
    ];
    for (const { q2Feedback, q2Extra } of casesExpectShortNotice) {
      const view = buildSessionResult({
        id: 's-r5-short',
        status: 'completed',
        overall_band: 6,
        questions: [question('q1'), question('q2'), question('q3')],
        responses: [
          response('q1', { band_fc: 6 }, { overall_band: 6 }),
          response('q2', q2Feedback, q2Extra),
        ],
      });
      assert.equal(view.partialGrading?.graded, 1);
      assert.equal(view.partialGrading?.total, 3);
      assert.equal(view.partialGrading?.notice, 'Phiên này mới chấm 1/3 câu.');
    }

    // R6 BOM contributor mismatch: completed q1 with "\ufeff6.5" band_fc is skipped by Python float(),
    // so overall_band is computed on q2 only (1/3) and JS must NOT claim "tính trên 2/3 câu".
    const bomCompletedMismatch = buildSessionResult({
      id: 's-r6-bom-completed',
      status: 'completed',
      overall_band: 6,
      questions: [question('q1'), question('q2'), question('q3')],
      responses: [
        response('q1', { band_fc: '\ufeff6.5' }, { overall_band: 6.5 }),
        response('q2', { band_fc: 6 }, { overall_band: 6 }),
      ],
    });
    assert.equal(bomCompletedMismatch.partialGrading?.graded, 2);
    assert.equal(bomCompletedMismatch.partialGrading?.total, 3);
    assert.equal(bomCompletedMismatch.partialGrading?.notice, 'Phiên này mới chấm 2/3 câu.');

    // R6 Python float() whitespace parity: U+0085 NEL is accepted by Python float() (unlike JS trim())
    const nelWhitespaceMatch = buildSessionResult({
      id: 's-r6-nel',
      status: 'completed',
      overall_band: 6.5,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { band_fc: '\u00856.5\u0085' }, { overall_band: 6.5 }),
      ],
    });
    assert.match(nelWhitespaceMatch.partialGrading?.notice || '', /tính trên 1\/2 câu/);

    // feedback as array ['{"band_fc":9}'] is NOT a string/dict in Python or parseFeedback -> ignored safely
    assert.equal(parseFeedback(['{"band_fc":9}']), null);
    const arrayFeedbackView = buildSessionResult({
      id: 's-r5-arr',
      status: 'completed',
      overall_band: 6,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { band_fc: 6 }, { overall_band: 6 }),
        response('q2', ['{"band_fc":9}'], { grading_status: 'failed', overall_band: null }),
      ],
    });
    assert.match(arrayFeedbackView.partialGrading?.notice || '', /tính trên 1\/2 câu/);

    // feedback as empty object {} is falsy in Python (`if not raw: continue`) -> final_band_p ignored
    const emptyObjView = buildSessionResult({
      id: 's-r5-empty-obj',
      status: 'completed',
      overall_band: 6,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', { overall_band: 6 }, { overall_band: 6 }),
        response('q2', {}, { grading_status: 'failed', overall_band: null, final_band_p: 7 }),
      ],
    });
    assert.match(emptyObjView.partialGrading?.notice || '', /tính trên 1\/2 câu/);

    // R7 / M1: JSON string "{}" + final_band_p != null diverges between sessions.py
    // (reads final_band_p) and pronunciation.py (_expected_session_bands skips `{}`),
    // whereas final_band_p == null is ignored identically by both Python paths.
    const emptyJsonStrDivergence = buildSessionResult({
      id: 's-r8-empty-json-str-crit',
      status: 'completed',
      overall_band: 5,
      questions: [question('q1'), question('q2'), question('q3')],
      responses: [
        response('q1', { band_fc: 5 }, { grading_status: 'completed', overall_band: 5 }),
        response('q2', '{}', { grading_status: 'completed', overall_band: 9, final_band_p: 9 }),
      ],
    });
    assert.equal(emptyJsonStrDivergence.partialGrading?.graded, 2);
    assert.equal(emptyJsonStrDivergence.partialGrading?.total, 3);
    assert.equal(emptyJsonStrDivergence.partialGrading?.notice, 'Phiên này mới chấm 2/3 câu.');

    const emptyJsonStrNoFinalP = buildSessionResult({
      id: 's-r8-empty-json-str-null-p',
      status: 'completed',
      overall_band: 5,
      questions: [question('q1'), question('q2'), question('q3')],
      responses: [
        response('q1', { band_fc: 5 }, { grading_status: 'completed', overall_band: 5 }),
        response('q2', '{}', { grading_status: 'failed', overall_band: null, final_band_p: null }),
      ],
    });
    assert.equal(emptyJsonStrNoFinalP.partialGrading?.graded, 1);
    assert.equal(emptyJsonStrNoFinalP.partialGrading?.total, 3);
    assert.equal(
      emptyJsonStrNoFinalP.partialGrading?.notice,
      'Phiên này mới chấm 1/3 câu — điểm đang tính trên 1/3 câu.',
    );

    // R9 regression guard: failed q2 with feedback '{}' and final_band_p != null keeps
    // contributors == [q1] == countedRows, so ONLY `emptyJsonString && final_band_p != null`
    // triggers the short fallback notice.
    const emptyJsonStrFailedFinalP = buildSessionResult({
      id: 's-r9-empty-json-str-failed-final-p',
      status: 'completed',
      overall_band: 5,
      questions: [question('q1'), question('q2'), question('q3')],
      responses: [
        response('q1', { band_fc: 5 }, { grading_status: 'completed', overall_band: 5 }),
        response('q2', '{}', { grading_status: 'failed', overall_band: null, final_band_p: 9 }),
      ],
    });
    assert.equal(emptyJsonStrFailedFinalP.partialGrading?.graded, 1);
    assert.equal(emptyJsonStrFailedFinalP.partialGrading?.total, 3);
    assert.equal(emptyJsonStrFailedFinalP.partialGrading?.notice, 'Phiên này mới chấm 1/3 câu.');

    // R9 M1: scored completed response with empty feedback '{}' and no band_* falls back
    // to retained overall_band instead of returning empty bandPills.
    const emptyJsonCompletedCard = buildSessionResult({
      id: 's-r9-empty-json-completed-card',
      status: 'completed',
      overall_band: 6,
      questions: [question('q1'), question('q2')],
      responses: [
        response('q1', '{}', { grading_status: 'completed', overall_band: 6, final_band_p: null }),
      ],
    });
    assert.equal(emptyJsonCompletedCard.cards[0].gradingFailed, false);
    assert.deepEqual(
      emptyJsonCompletedCard.cards[0].bandPills,
      [{ key: 'overall', label: 'Band', value: 6 }],
    );
    assert.equal(emptyJsonCompletedCard.cards[1].response, null);
    assert.deepEqual(emptyJsonCompletedCard.cards[1].bandPills, []);

    // R7 / R8 M2: 60-day content retention nulls feedback + stamps content_purged_at while
    // retaining overall_band; banner AND responseCards both treat completed scored rows as graded.
    const purgedView = buildSessionResult({
      id: 's-r8-content-purged',
      status: 'completed',
      overall_band: 6,
      content_purged_at: '2026-10-01T00:00:00Z',
      questions: [question('q1'), question('q2'), question('q3')],
      responses: [
        response('q1', null, { grading_status: 'completed', overall_band: 6 }),
        response('q2', null, { grading_status: 'failed', overall_band: null }),
      ],
    });
    assert.equal(purgedView.partialGrading?.graded, 1);
    assert.equal(purgedView.partialGrading?.total, 3);
    assert.equal(purgedView.partialGrading?.notice, 'Phiên này mới chấm 1/3 câu.');
    assert.equal(purgedView.cards[0].gradingFailed, false);
    assert.equal(purgedView.cards[0].contentPurged, true);
    assert.deepEqual(purgedView.cards[0].bandPills, [{ key: 'overall', label: 'Band', value: 6 }]);
    assert.equal(purgedView.cards[1].gradingFailed, true);
    assert.deepEqual(purgedView.cards[1].bandPills, []);
    assert.equal(purgedView.cards[2].gradingFailed, false);
    assert.deepEqual(purgedView.cards[2].bandPills, []);
  });

  test('optional followup questions do not inflate total or trigger partial-grading warnings (mục 37)', () => {
    const scored = { band_fc: 6, band_lr: 7, band_gra: 6, band_p: 7 };
    const followupQ = { ...question('q-f'), question_type: 'followup' };
    const skippedFollowup = buildSessionResult({
      id: 's-followup-skipped',
      status: 'completed',
      overall_band: 6.5,
      questions: [question('q1'), question('q2'), question('q3'), followupQ],
      responses: [
        response('q1', scored, { overall_band: 6.5 }),
        response('q2', scored, { overall_band: 6.5 }),
        response('q3', scored, { overall_band: 6.5 }),
      ],
    });
    assert.equal(skippedFollowup.partialGrading, null);

    const partialWithSkippedFollowup = buildSessionResult({
      id: 's-followup-partial',
      status: 'completed',
      overall_band: 6.5,
      questions: [question('q1'), question('q2'), question('q3'), followupQ],
      responses: [
        response('q1', scored, { overall_band: 6.5 }),
        response('q2', scored, { overall_band: 6.5 }),
        response('q3', null, { grading_status: 'failed', overall_band: null }),
      ],
    });
    assert.equal(partialWithSkippedFollowup.partialGrading?.graded, 2);
    assert.equal(partialWithSkippedFollowup.partialGrading?.total, 3);
    assert.equal(partialWithSkippedFollowup.partialGrading?.notice, 'Phiên này mới chấm 2/3 câu — điểm đang tính trên 2/3 câu.');

    const partialWithGradedFollowup = buildSessionResult({
      id: 's-followup-graded-ignored',
      status: 'completed',
      overall_band: 6.5,
      questions: [question('q1'), question('q2'), question('q3'), followupQ],
      responses: [
        response('q1', scored, { overall_band: 6.5 }),
        response('q2', scored, { overall_band: 6.5 }),
        response('q3', null, { grading_status: 'failed', overall_band: null }),
        response('q-f', { band_fc: 7, band_lr: 7, band_gra: 7, band_p: 7 }, { overall_band: 7 }),
      ],
    });
    assert.equal(partialWithGradedFollowup.partialGrading?.graded, 2);
    assert.equal(partialWithGradedFollowup.partialGrading?.total, 3);
    assert.equal(partialWithGradedFollowup.partialGrading?.notice, 'Phiên này mới chấm 2/3 câu — điểm đang tính trên 2/3 câu.');
  });

  test('legacy rows without grading_status=completed do not synthesize canonical criterion bands', () => {
    const view = buildSessionResult({
      id: 'legacy-null-status',
      status: 'completed',
      overall_band: 6,
      questions: [question('q1')],
      responses: [response('q1', { band_fc: 6.5, band_lr: 6.5, band_gra: 6.0 }, { grading_status: null })],
    });
    assert.deepEqual(view.bands, { fc: null, lr: null, gra: null, p: null });
  });

  test('hides partial notice when all questions are graded, zero graded, or sealed', () => {
    const questions = ['q1', 'q2'].map((id) => question(id));
    const fullView = buildSessionResult({
      id: 's-full',
      status: 'completed',
      overall_band: 6,
      questions,
      responses: [
        response('q1', { overall_band: 6 }, { overall_band: 6 }),
        response('q2', { overall_band: 6 }, { overall_band: 6 }),
      ],
    });
    assert.equal(fullView.partialGrading, null);

    const zeroView = buildSessionResult({
      id: 's-zero',
      status: 'in_progress',
      overall_band: null,
      questions,
      responses: [],
    });
    assert.equal(zeroView.partialGrading, null);

    const sealedView = buildSessionResult({
      id: 's-sealed',
      status: 'completed',
      overall_band: 6,
      results_sealed: true,
      questions,
      responses: [response('q1', { overall_band: 6 }, { overall_band: 6 })],
    });
    assert.equal(sealedView.partialGrading, null);
  });

  test('formats rounded speaking rate and duration when backend provides words_per_minute and hides when null or purged', () => {
    const view = buildSessionResult({
      id: 's-wpm',
      status: 'completed',
      mode: 'test_part',
      overall_band: 6.5,
      questions: [question('q1'), question('q2'), question('q3')],
      responses: [
        response('q1', { fc_feedback: 'Ổn' }, { words_per_minute: 118.4, duration_seconds: 42.2 }),
        response('q2', { fc_feedback: 'Ngắn' }, { words_per_minute: null, duration_seconds: 2.4 }),
        response('q3', { fc_feedback: 'Đã dọn' }, { words_per_minute: null, duration_seconds: 40.0 }),
      ],
    });
    assert.equal(view.cards[0].speechRateText, 'Tốc độ nói: 118 từ/phút (cả câu trả lời, 42 giây)');
    assert.equal(view.cards[1].speechRateText, null);
    assert.equal(view.cards[2].speechRateText, null);

    const purgedView = buildSessionResult({
      id: 's-wpm-purged',
      status: 'completed',
      overall_band: 6.5,
      content_purged_at: '2026-10-01T00:00:00Z',
      questions: [question('q1')],
      responses: [
        response('q1', null, { overall_band: 6.5, words_per_minute: 118.4, duration_seconds: 42.0 }),
      ],
    });
    assert.equal(purgedView.cards[0].speechRateText, null);
  });

  test('the date of the earlier session carries its year once the year is over', (t) => {
    const dateAt = (now) => {
      t.mock.timers.setTime(Date.parse(now));
      return buildSessionResult({
        id: 's-curr', status: 'completed', mode: 'practice', overall_band: 6.0, questions: [], responses: [],
        previous_same_topic: { session_id: 's-prev', completed_at: '2026-12-31T16:30:00Z', overall_band: 5.5 },
      }).previousSameTopic.dateLabel;
    };
    t.mock.timers.enable({ apis: ['Date'] });
    assert.equal(dateAt('2026-12-31T23:40:00+07:00'), '31/12');
    assert.equal(dateAt('2027-01-01T00:10:00+07:00'), '31/12/2026');
  });

  test('buildPreviousSameTopicComparison builds arrows, omits missing criteria, and rejects ineligible sessions', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T03:00:00Z') });
    const prev = {
      session_id: 's-prev',
      completed_at: '2026-12-04T03:00:00Z',
      started_at: '2026-12-04T02:50:00Z',
      overall_band: 5.5,
      band_fc: 5.5,
      band_lr: 5.5,
      band_gra: 6.5,
      band_p: null,
    };
    const view = buildSessionResult({
      id: 's-curr',
      status: 'completed',
      mode: 'practice',
      overall_band: 6.0,
      band_fc: 6.0,
      band_lr: 5.5,
      band_gra: 6.0,
      band_p: 6.5,
      previous_same_topic: prev,
      questions: [question('q1')],
      responses: [response('q1', { strengths: ['Rõ'] })],
    });
    assert.deepEqual(view.previousSameTopic, {
      sessionId: 's-prev',
      href: '/result?session_id=s-prev',
      dateLabel: '04/12',
      overall: {
        prev: 5.5,
        curr: 6.0,
        prevText: '5.5',
        currText: '6.0',
        direction: 'up',
        arrow: '▲',
      },
      criteria: [
        { key: 'fc', label: 'FC', prev: 5.5, curr: 6.0, prevText: '5.5', currText: '6.0', direction: 'up', arrow: '▲' },
        { key: 'lr', label: 'LR', prev: 5.5, curr: 5.5, prevText: '5.5', currText: '5.5', direction: 'same', arrow: '=' },
        { key: 'gra', label: 'GRA', prev: 6.5, curr: 6.0, prevText: '6.5', currText: '6.0', direction: 'down', arrow: '▼' },
      ],
    });

    assert.equal(buildSessionResult({
      id: 's-no-curr-band',
      status: 'completed',
      mode: 'practice',
      overall_band: null,
      previous_same_topic: prev,
      questions: [],
      responses: [],
    }).previousSameTopic, null);

    assert.equal(buildSessionResult({
      id: 's-ft',
      status: 'completed',
      mode: 'test_full',
      overall_band: 6.0,
      previous_same_topic: prev,
      questions: [],
      responses: [],
    }).previousSameTopic, null);

    assert.equal(buildSessionResult({
      id: 's-mock',
      status: 'completed',
      mode: 'practice',
      sitting_id: 'sit-1',
      overall_band: 6.0,
      previous_same_topic: prev,
      questions: [],
      responses: [],
    }).previousSameTopic, null);
  });
});

describe('grammarPracticeIndex', () => {
  test('maps category/slug to first published bank id and skips missing slug/category or malformed payloads', () => {
    const map = grammarPracticeIndex({
      banks: [
        { id: 'bank-first', category: 'foundations', slug: 'articles' },
        { id: 'bank-second', category: 'foundations', slug: 'articles' },
        { id: 'bank-no-slug', category: 'tenses', slug: null },
        { id: 'bank-no-cat', category: null, slug: 'past-simple' },
        { id: '', category: 'tenses', slug: 'future-forms' },
      ],
    });
    assert.equal(map.size, 1);
    assert.equal(map.get('foundations/articles'), 'bank-first');
    assert.equal(map.has('tenses/null'), false);
    assert.equal(grammarPracticeIndex(null).size, 0);
    assert.equal(grammarPracticeIndex({ banks: 'bad' }).size, 0);
  });
});
