import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeResponseRegrade,
  normalizeSessionRegrade,
  normalizeSpeakingSessionDetail,
  normalizeSpeakingSessionFilters,
  normalizeSpeakingSessionList,
  normalizeSpeakingSessionView,
  normalizeSummaryRebuild,
  speakingResponseNeedsRepair,
  speakingSessionSearch,
} from '../lib/admin-speaking-sessions-model.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-admin)/(speaking-sessions)', 'admin', 'speaking', 'sessions', 'page.tsx');
const COMPONENT = read('app', '(authed-admin)/(speaking-sessions)', 'admin', 'speaking', 'sessions', 'admin-speaking-sessions.tsx');
const LAYOUT = read('app', '(authed-admin)', 'layout.tsx') + read('app', '(authed-admin)', '(speaking-sessions)', 'layout.tsx');
const CSS = read('public', 'css', 'admin-speaking-sessions-next.css');
const HUB = read('app', '(authed-admin)/(speaking)', 'admin', 'speaking', 'page.tsx');
const CHROME = read('public', 'js', 'components', 'aver-admin-chrome.js');
const WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');
const CONFIG = read('next.config.ts');

const row = { id: 's1', user_id: 'u1', user_email: 'student@example.test', user_lookup_failed: false, mode: 'test_part', part: 2, topic: 'Home', status: 'completed', started_at: '2026-08-12T00:00:00Z', completed_at: null, overall_band: 6.5, band_fc: 6, band_lr: 6.5, band_gra: 6, band_p: 7, error_code: null, error_message: null, failed_step: null, last_error_at: null };

describe('Speaking Sessions native model', () => {
  test('normalizes URL filters and preserves valid deep-link state', () => {
    const filters = normalizeSpeakingSessionFilters({ email: ' x@example.test ', mode: 'test_part', status: 'completed', error: 'has_error', dateFrom: '2026-08-01', dateTo: '2026-08-13' });
    assert.deepEqual(filters, { email: 'x@example.test', mode: 'test_part', status: 'completed', error: 'has_error', dateFrom: '2026-08-01', dateTo: '2026-08-13' });
    assert.equal(speakingSessionSearch(filters, 's/1'), 'email=x%40example.test&mode=test_part&status=completed&error=has_error&from=2026-08-01&to=2026-08-13&session=s%2F1');
    assert.deepEqual(normalizeSpeakingSessionFilters({ mode: 'evil', status: 'done', error: 'x', dateFrom: '../x' }), { email: '', mode: '', status: '', error: '', dateFrom: '', dateTo: '' });
  });

  test('keeps lookup failure truthful and discards malformed list rows', () => {
    const result = normalizeSpeakingSessionList([{ ...row, user_lookup_failed: true }, { nope: true }]);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].userLookupFailed, true);
    assert.equal(result.malformedCount, 1);
    assert.equal(result.returnedCount, 2);
    assert.equal(normalizeSpeakingSessionList({}), null);
  });

  test('preserves resumeActive tri-state (true/false/null) and resumeExpiresAt on list and detail (#111)', () => {
    const expiry = '2026-08-13T00:00:00Z';
    const list = normalizeSpeakingSessionList([
      { ...row, id: 's-true', status: 'in_progress', resume_active: true, resume_expires_at: expiry },
      { ...row, id: 's-false', status: 'in_progress', resume_active: false, resume_expires_at: expiry },
      { ...row, id: 's-null', status: 'in_progress', resume_active: null, resume_expires_at: null },
      { ...row, id: 's-missing', status: 'in_progress' },
    ]);
    assert.equal(list.rows[0].resumeActive, true);
    assert.equal(list.rows[0].resumeExpiresAt, expiry);
    assert.equal(list.rows[1].resumeActive, false);
    assert.equal(list.rows[1].resumeExpiresAt, expiry);
    assert.equal(list.rows[2].resumeActive, null);
    assert.equal(list.rows[2].resumeExpiresAt, null);
    assert.equal(list.rows[3].resumeActive, null);
    assert.equal(list.rows[3].resumeExpiresAt, null);

    const detail = (extra) => normalizeSpeakingSessionDetail({
      ...row,
      p1_session_id: null, p2_session_id: null, p3_session_id: null,
      full_test_siblings_lookup_failed: false,
      questions: [], responses: [],
      questions_lookup_failed: false, responses_lookup_failed: false,
      ...extra,
    }, 's1');
    assert.equal(detail({ resume_active: true, resume_expires_at: expiry }).resumeActive, true);
    assert.equal(detail({ resume_active: false, resume_expires_at: expiry }).resumeActive, false);
    assert.equal(detail({ resume_active: null }).resumeActive, null);
    assert.equal(detail({}).resumeActive, null);
  });

  test('normalizes detail, feedback and rejects unsafe audio URL', () => {
    const result = normalizeSpeakingSessionDetail({ ...row, p1_session_id: 's1', p2_session_id: 's2', p3_session_id: 's3', full_test_siblings_lookup_failed: false, questions: [{ id: 'q1', question_text: '<script>x</script>', order_num: 1, cue_card_bullets: ['when you went'], cue_card_reflection: 'and explain why.' }], responses: [{ id: 'r1', question_id: 'q1', transcript: '<img onerror=x>', overall_band: 6, feedback: JSON.stringify({ grammar_issues: ['issue'], sample_answer: 'safe' }), audio_playback_url: 'javascript:alert(1)', audio_storage_path: 'stored', grading_status: 'completed', stt_status: 'completed' }], questions_lookup_failed: false, responses_lookup_failed: false }, 's1');
    assert.equal(result.questions[0].text, '<script>x</script>');
    assert.equal(result.responses[0].transcript, '<img onerror=x>');
    assert.equal(result.responses[0].audioUrl, null);
    assert.equal(result.responses[0].audioStored, true);
    assert.deepEqual(result.questions[0].cueBullets, ['when you went']);
    assert.equal(result.questions[0].cueReflection, 'and explain why.');
    assert.deepEqual([result.p1SessionId, result.p2SessionId, result.p3SessionId], ['s1', 's2', 's3']);
    assert.equal(result.fullTestSiblingsLookupFailed, false);
    assert.deepEqual(result.responses[0].feedback.grammarIssues, ['issue']);
    assert.equal(normalizeSpeakingSessionDetail({ ...row, questions: [], responses: [] }, 'other'), null);
  });

  test('requires mutation acknowledgements to match exact resources', () => {
    assert.ok(normalizeResponseRegrade({ ok: true, response_id: 'r1', session_id: 's1', overall_band: 7, session_updated: true, remaining_failed: 0 }, 'r1', 's1'));
    assert.equal(normalizeResponseRegrade({ ok: true, response_id: 'other', session_id: 's1', remaining_failed: 0 }, 'r1', 's1'), null);
    assert.equal(normalizeResponseRegrade({ ok: true, response_id: 'r1', session_id: 's1', session_updated: true }, 'r1', 's1'), null);
    assert.deepEqual(normalizeSessionRegrade({ ok: false, partial_failure: true, session_id: 's1', regraded: 1, skipped: 2, failed: 1, failed_details: ['x'] }, 's1').failedDetails, ['x']);
    assert.equal(normalizeSessionRegrade({ ok: true, partial_failure: false, session_id: 's1', regraded: -1, skipped: 0, failed: 0 }, 's1'), null);
    assert.equal(normalizeSummaryRebuild({ ok: true, sessions: [{ session_id: 's1', ok: true }, { session_id: 's2', ok: false, error: 'x' }] }, ['s1', 's2']).length, 2);
    assert.equal(normalizeSummaryRebuild({ ok: true, sessions: [{ session_id: 's1', ok: true }] }, ['s1', 's2']), null);
  });

  test('preserves view=class and cohort separately from date filters and detects responses needing repair', () => {
    const viewState = normalizeSpeakingSessionView({ view: 'class', cohort: ' cohort-9 ' });
    assert.deepEqual(viewState, { isClassView: true, view: 'class', cohort: 'cohort-9' });
    assert.deepEqual(normalizeSpeakingSessionView({ view: 'other', cohort: 'cohort-9' }), { isClassView: false, view: '', cohort: '' });

    const filters = normalizeSpeakingSessionFilters({ dateFrom: '2026-08-01' });
    assert.equal(
      speakingSessionSearch(filters, 's/1', viewState),
      'from=2026-08-01&view=class&cohort=cohort-9&session=s%2F1',
    );

    assert.equal(speakingResponseNeedsRepair({ gradingStatus: 'failed', overallBand: 6.0 }), true);
    assert.equal(speakingResponseNeedsRepair({ gradingStatus: 'awaiting_budget', overallBand: null }), true);
    assert.equal(speakingResponseNeedsRepair({ gradingStatus: 'completed', overallBand: 6.5 }), false);
    assert.equal(speakingResponseNeedsRepair({ gradingStatus: 'pending', overallBand: 6.0 }), false);
  });
});

describe('/admin/speaking/sessions native ownership and UX contract', () => {
  test('owns clean route without redeploying the retired rollback page', () => {
    assert.match(PAGE, /function AdminSpeakingSessionsPage/);
    assert.doesNotMatch(CONFIG, /source:\s*['"]\/admin\/speaking\/sessions['"]/);
    assert.throws(
      () => lstatSync(join(ROOT, 'public', 'pages', 'admin', 'speaking', 'sessions.html')),
      { code: 'ENOENT' },
    );
    assert.ok(existsSync(join(ROOT, 'tests', 'fixtures', 'legacy-html-retired', 'pages', 'admin', 'speaking', 'sessions.html')));
    assert.match(HUB, /href: '\/admin\/speaking\/sessions'/);
    assert.match(CHROME, /slug: 'sessions'[^\n]+href: '\/admin\/speaking\/sessions'/);
  });

  test('uses backend admin truth, shared dialog and canonical readback', () => {
    assert.match(PAGE, /<AdminAccessGate>/);
    assert.match(PAGE, /subsection="sessions"/);
    assert.match(COMPONENT, /Promise\.all\(\[loadDetail\(detailId\), loadList\(filters, true\)\]\)/);
    assert.match(COMPONENT, /mutationLock\.current/);
    assert.match(COMPONENT, /listSequence/);
    assert.match(COMPONENT, /detailSequence/);
    assert.match(COMPONENT, /user_email/);
    assert.match(COMPONENT, /profileId\.current !== account/);
    assert.match(COMPONENT, /snapshot\?\.key === targetKey/);
    assert.match(COMPONENT, /sessionId: data\.p1SessionId!/);
    assert.match(COMPONENT, /detailId: data\.id, full: true, p2Id: data\.p2SessionId, p3Id: data\.p3SessionId/);
    assert.match(COMPONENT, /loadDetail\(detailId\)/);
    assert.doesNotMatch(COMPONENT, /window\.api\.get<unknown>\('\/admin\/users'\)/);
    assert.match(COMPONENT, /<Dialog open=/);
    assert.doesNotMatch(COMPONENT, /\balert\(|\bconfirm\(|dangerouslySetInnerHTML/);
  });

  test('loads governed styles and CI browser verifier', () => {
    for (const style of ['admin-components.css', 'admin-buttons.css', 'admin-status.css', 'admin-speaking-sessions-next.css']) assert.ok(LAYOUT.includes(style));
    assert.match(CSS, /@media\(max-width:768px\)/);
    assert.match(CSS, /@media\(max-width:480px\)/);
    assert.match(CSS, /:focus-visible/);
    assert.match(CSS, /@media\(prefers-reduced-motion:reduce\)/);
    assert.match(WORKFLOW, /\(authed-admin\)\/\(speaking-sessions\)/);
    assert.match(WORKFLOW, /verify-admin-speaking-sessions-flow\.mjs/);
  });
});
