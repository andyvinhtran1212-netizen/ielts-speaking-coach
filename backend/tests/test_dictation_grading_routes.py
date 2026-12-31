"""Real router/wire contracts with scoped offline PostgREST fixtures."""
from __future__ import annotations

import copy
import hashlib
import json
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import test_listening_test_dictation as fixtures
from main import app
from routers import listening as router
from routers.listening import dictation as dictation_module


def world(monkeypatch, *, enabled=True, text='— Hello there.'):
    db, auth = fixtures._patch(monkeypatch, user_id=str(uuid4()))
    test = fixtures._seed_test(db)
    fixtures._seed_section(db, test['id'], 1, text)
    monkeypatch.setattr(router.settings, 'DICTATION_LEXICAL_V2_ENABLED', enabled)
    return db, auth, test


def start(test, auth, version='lexical-v2'):
    return fixtures._run(router.start_dictation_attempt(test['id'], section_num=1,
        body=router.DictationAttemptStartRequest(grading_version=version, renderer_affinity_protocol='claim-v1'),
        authorization=auth))


def answer(attempt, auth, *, version='lexical-v2', digest=None, text='Hello there.'):
    return fixtures._run(router.grade_and_save_dictation_attempt_sentence(UUID(attempt['attempt_id']), 0,
        body=router.DictationAttemptAnswerRequest(user_transcript=text, grading_version=version,
            reference_sha256=digest if digest is not None else attempt.get('reference_sha256')),
        authorization=auth))


def submission(attempt, **changes):
    return router.DictationSessionRequest.model_validate({
        'attempt_id': attempt['attempt_id'], 'test_id': attempt['test_id'], 'section_num': 1,
        'client_request_id': str(uuid4()), 'grading_version': attempt['grading_version'],
        'reference_sha256': attempt.get('reference_sha256'),
        'sentences': [{'sentence_idx': 0, 'user_transcript': 'Hello there.'}], **changes})


def test_actual_start_grade_resume_complete_and_lost_ack_use_frozen_v2_after_rollback(monkeypatch):
    db, auth, test = world(monkeypatch)
    attempt = start(test, auth)
    assert attempt['grading_version'] == 'lexical-v2' and len(attempt['reference_sha256']) == 64
    assert attempt['units'][0]['text'] == '— Hello there.'
    # New starts off and edited canonical source must not affect existing work.
    monkeypatch.setattr(router.settings, 'DICTATION_LEXICAL_V2_ENABLED', False)
    db.tables['listening_content'][0]['transcript'] = 'Edited current source.'
    resumed = start(test, auth, None)
    assert resumed['created'] is False and resumed['reference_sha256'] == attempt['reference_sha256']
    graded = answer(attempt, auth)
    assert (graded['score'], graded['correct_words'], graded['total_words']) == (1, 2, 2)
    assert graded['grading_evidence']['reference'] == '— Hello there.'
    receipt = submission(attempt)
    report = fixtures._run(router.submit_listening_dictation_session(receipt, authorization=auth))
    frozen = copy.deepcopy(db.tables['dictation_sessions'])
    assert report['grading_version'] == 'lexical-v2' and report['accuracy'] == 1
    assert report['results'][0]['reference'] == '— Hello there.'
    retry = fixtures._run(router.submit_listening_dictation_session(receipt, authorization=auth))
    lookup = fixtures._run(router.get_listening_dictation_session_by_request(receipt.client_request_id, authorization=auth))
    assert retry == lookup == {**report, 'test_title': None}
    assert len(db.tables['dictation_sessions']) == 1 and db.tables['dictation_sessions'] == frozen


@pytest.mark.parametrize('version,digest', [(None, None), ('legacy-whitespace-v1', None),
                                         ('lexical-v2', 'a' * 64)])
def test_old_or_mismatched_consumer_cannot_write_active_v2_or_replay_v2_receipt(monkeypatch, version, digest):
    db, auth, test = world(monkeypatch)
    attempt = start(test, auth)
    body = router.DictationAttemptAnswerRequest(user_transcript='Hello there.', grading_version=version,
                                               reference_sha256=digest)
    before = copy.deepcopy(db.tables)
    with pytest.raises(HTTPException) as error:
        fixtures._run(router.grade_and_save_dictation_attempt_sentence(UUID(attempt['attempt_id']), 0,
            body=body, authorization=auth))
    assert error.value.status_code == 409 and db.tables == before
    answer(attempt, auth)
    receipt = submission(attempt)
    fixtures._run(router.submit_listening_dictation_session(receipt, authorization=auth))
    before = copy.deepcopy(db.tables)
    replay = receipt.model_copy(update={'grading_version': version, 'reference_sha256': digest})
    with pytest.raises(HTTPException) as error:
        fixtures._run(router.submit_listening_dictation_session(replay, authorization=auth))
    assert error.value.status_code == 409 and db.tables == before


# D-398: a source with no word at all is no longer offered as units, so its
# new start fails earlier (404 "no dictation content") instead of reaching the
# lexical gate (422). The parent is seeded as it was before that change.
@pytest.mark.parametrize('text,status', [(' . — , ', 404), ("'cause we left'", 422), ('“unclosed', 422)])
def test_new_invalid_or_ambiguous_source_does_not_retire_expired_parent(monkeypatch, text, status):
    db, auth, test = world(monkeypatch, text=text)
    with monkeypatch.context() as before_d398:
        before_d398.setattr(dictation_module, '_has_words', bool)
        old = start(test, auth, None)
    parent = db.tables['dictation_attempts'][0]
    parent['resume_expires_at'] = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    before = copy.deepcopy(db.tables)
    with pytest.raises(HTTPException) as error:
        start(test, auth)
    assert error.value.status_code == status and db.tables == before
    assert parent['id'] == old['attempt_id'] and parent['status'] == 'in_progress'


def test_default_legacy_remains_legacy_even_when_new_starts_are_enabled(monkeypatch):
    db, auth, test = world(monkeypatch)
    attempt = start(test, auth, None)
    persisted = db.tables['dictation_attempts'][0]
    assert 'grading_version' not in persisted and 'reference_sha256' not in persisted
    assert attempt['grading_version'] == 'legacy-whitespace-v1' and attempt['reference_sha256'] is None
    resumed = start(test, auth)
    assert resumed['grading_version'] == 'legacy-whitespace-v1' and resumed['created'] is False
    graded = answer(attempt, auth, version=None)
    assert (graded['score'], graded['total_words']) == (.6667, 3)
    assert 'grading_evidence' not in db.tables['dictation_attempt_answers'][0]


def test_disabled_new_policy_fails_before_any_attempt_mutation(monkeypatch):
    db, auth, test = world(monkeypatch, enabled=False)
    before = copy.deepcopy(db.tables)
    with pytest.raises(HTTPException) as error:
        start(test, auth)
    assert error.value.status_code == 503 and db.tables == before
    capabilities = fixtures._run(router.dictation_grading_capabilities(authorization=auth))
    assert capabilities['new_start_versions'] == ['legacy-whitespace-v1']
    assert capabilities['readable_versions'] == ['legacy-whitespace-v1', 'lexical-v2']


def test_existing_fingerprint_is_identical_with_missing_or_explicit_legacy_ack(monkeypatch):
    _, auth, test = world(monkeypatch)
    attempt = start(test, auth, None)
    old = submission(attempt, grading_version=None, reference_sha256=None)
    original_payload = old.model_dump(mode='json', exclude={'client_request_id', 'grading_version', 'reference_sha256'})
    digest = hashlib.sha256(json.dumps(original_payload, ensure_ascii=False, sort_keys=True,
                                       separators=(',', ':')).encode()).hexdigest()
    assert router._dictation_submission_fingerprint(old) == digest
    assert router._dictation_submission_fingerprint(old.model_copy(update={
        'grading_version': 'legacy-whitespace-v1'})) == digest
    assert router._dictation_submission_fingerprint(old.model_copy(update={
        'grading_version': 'lexical-v2', 'reference_sha256': 'a' * 64})) != digest


def test_n_minus_one_receipt_can_finish_and_retry_an_explicit_legacy_parent_with_a_frozen_hash(monkeypatch):
    db, auth, test = world(monkeypatch)
    attempt = start(test, auth, 'legacy-whitespace-v1')
    assert attempt['reference_sha256'] is not None
    old_answer = router.DictationAttemptAnswerRequest(user_transcript='Hello there.')
    graded = fixtures._run(router.grade_and_save_dictation_attempt_sentence(UUID(attempt['attempt_id']), 0,
        body=old_answer, authorization=auth))
    assert graded['grading_version'] == 'legacy-whitespace-v1' and graded['score'] == .6667
    old_receipt = submission(attempt, grading_version=None, reference_sha256=None)
    client = TestClient(app)
    headers = {'Authorization': auth}
    response = client.post('/api/listening/tests/dictation/session', headers=headers,
                           json=old_receipt.model_dump(mode='json'))
    assert response.status_code == 200, response.text
    stored = response.json()
    assert stored['grading_version'] == 'legacy-whitespace-v1'
    assert stored['reference_sha256'] == attempt['reference_sha256']
    before = copy.deepcopy(db.tables)
    replay = client.post('/api/listening/tests/dictation/session', headers=headers,
                         json=old_receipt.model_dump(mode='json'))
    recovered = client.get('/api/listening/tests/dictation/session/by-request/' + str(old_receipt.client_request_id), headers=headers)
    assert replay.status_code == recovered.status_code == 200
    assert replay.json()['session_id'] == recovered.json()['session_id'] == stored['session_id']
    assert db.tables == before
    explicit_ack = old_receipt.model_copy(update={'grading_version': 'legacy-whitespace-v1',
                                                'reference_sha256': attempt['reference_sha256']})
    assert router._dictation_submission_fingerprint(explicit_ack) == router._dictation_submission_fingerprint(old_receipt)


def test_actual_http_wire_exposes_strict_policy_and_unicode_evidence(monkeypatch):
    db, auth, test = world(monkeypatch)
    client = TestClient(app)
    url = f"/api/listening/tests/{test['id']}/dictation/attempts?section_num=1"
    before = copy.deepcopy(db.tables)
    unsupported = client.post(url, headers={'Authorization': auth}, json={'grading_version': 'lexical-v3'})
    assert unsupported.status_code == 422 and db.tables == before
    response = client.post(url, headers={'Authorization': auth}, json={'grading_version': 'lexical-v2',
                                                                       'renderer_affinity_protocol': 'claim-v1'})
    assert response.status_code == 200, response.text
    attempt = response.json()
    response = client.post(f"/api/listening/tests/dictation/attempts/{attempt['attempt_id']}/sentences/0",
        headers={'Authorization': auth}, json={'user_transcript': 'Hello there.', 'grading_version': 'lexical-v2',
                                               'reference_sha256': attempt['reference_sha256']})
    assert response.status_code == 200, response.text
    graded = response.json()
    assert graded['offset_unit'] == 'unicode_codepoint'
    assert graded['reference_segments'][0]['raw'] == '—'
    assert graded['grading_evidence']['diff'] == graded['diff']
    schema = app.openapi()
    route_schema = schema['paths'][f'/api/listening/tests/dictation/attempts/{{attempt_id}}/sentences/{{sentence_idx}}']['post']
    assert route_schema['responses']['200']['content']['application/json']['schema']['$ref'].endswith('/DictationSentenceGrade')
    assert route_schema['responses']['409']['content']['application/json']['schema']['$ref'].endswith('/DictationPolicyErrorResponse')


@pytest.mark.parametrize('version', ['legacy-whitespace-v1', 'lexical-v2'])
def test_practice_route_matches_grade_diff_on_completed_attempt_without_db_writes(monkeypatch, version):
    db, auth, test = world(monkeypatch, enabled=True, text='— Hello there.')
    client = TestClient(app)
    attempt = start(test, auth, version)
    attempt_id = attempt['attempt_id']

    graded_resp = client.post(
        f'/api/listening/tests/dictation/attempts/{attempt_id}/sentences/0',
        headers={'Authorization': auth},
        json={
            'user_transcript': 'Hello.',
            'grading_version': version,
            'reference_sha256': attempt.get('reference_sha256'),
        },
    )
    assert graded_resp.status_code == 200, graded_resp.text
    expected_grade = graded_resp.json()

    receipt = submission(attempt, sentences=[{'sentence_idx': 0, 'user_transcript': 'Hello.'}])
    submit_resp = client.post(
        '/api/listening/tests/dictation/session',
        headers={'Authorization': auth},
        json=receipt.model_dump(mode='json'),
    )
    assert submit_resp.status_code == 200, submit_resp.text
    assert db.tables['dictation_attempts'][0]['status'] == 'completed'

    write_calls = []
    original_table = db.table

    class TrackingTable:
        def __init__(self, name, inner):
            self._name = name
            self._inner = inner

        def __getattr__(self, item):
            attr = getattr(self._inner, item)
            if item in ('upsert', 'update', 'insert', 'delete') and self._name in (
                'dictation_attempt_answers', 'dictation_attempts', 'dictation_sessions',
            ):
                def wrapped(*args, **kwargs):
                    write_calls.append((self._name, item))
                    return attr(*args, **kwargs)
                return wrapped
            return attr

    monkeypatch.setattr(db, 'table', lambda name: TrackingTable(name, original_table(name)))
    snapshot_before = copy.deepcopy(db.tables)

    practice_resp = client.post(
        f'/api/listening/tests/dictation/attempts/{attempt_id}/sentences/0/practice',
        headers={'Authorization': auth},
        json={'user_transcript': 'Hello.', 'grading_version': 'lexical-v2'},
    )
    assert practice_resp.status_code == 200, practice_resp.text
    practiced = practice_resp.json()
    assert practiced['score'] == expected_grade['score']
    assert practiced['correct_words'] == expected_grade['correct_words']
    assert practiced['total_words'] == expected_grade['total_words']
    assert practiced['diff'] == expected_grade['diff']
    assert practiced['grading_version'] == version
    assert write_calls == []
    assert db.tables == snapshot_before


def test_practice_route_enforces_ownership_status_exam_only_and_class_section(monkeypatch):
    import test_assigned_listening_dictation as assigned_fixtures

    db, auth, test = world(monkeypatch, enabled=True, text='First sentence. Second sentence.')
    client = TestClient(app)
    attempt = start(test, auth, 'lexical-v2')
    attempt_id = attempt['attempt_id']

    # in_progress -> 409
    in_prog = client.post(
        f'/api/listening/tests/dictation/attempts/{attempt_id}/sentences/0/practice',
        headers={'Authorization': auth},
        json={'user_transcript': 'First sentence.'},
    )
    assert in_prog.status_code == 409

    # abandoned -> 409
    db.tables['dictation_attempts'][0]['status'] = 'abandoned'
    abandoned = client.post(
        f'/api/listening/tests/dictation/attempts/{attempt_id}/sentences/0/practice',
        headers={'Authorization': auth},
        json={'user_transcript': 'First sentence.'},
    )
    assert abandoned.status_code == 409

    # completed + another user -> 404
    db.tables['dictation_attempts'][0]['status'] = 'completed'

    async def _other_user(_authz):
        return {'id': 'other-user'}

    with monkeypatch.context() as mp:
        mp.setattr(router, '_require_auth', _other_user)
        other_user = client.post(
            f'/api/listening/tests/dictation/attempts/{attempt_id}/sentences/0/practice',
            headers={'Authorization': 'Bearer other-user'},
            json={'user_transcript': 'First sentence.'},
        )
        assert other_user.status_code == 404

    # exam_only / non-public test blocked identically to canonical grade route
    db.tables['listening_tests'][0]['is_public'] = False
    db.tables['listening_tests'][0]['exam_only'] = True
    exam_only_resp = client.post(
        f'/api/listening/tests/dictation/attempts/{attempt_id}/sentences/0/practice',
        headers={'Authorization': auth},
        json={'user_transcript': 'First sentence.'},
    )
    db.tables['dictation_attempts'][0]['status'] = 'in_progress'
    canonical_blocked = client.post(
        f'/api/listening/tests/dictation/attempts/{attempt_id}/sentences/0',
        headers={'Authorization': auth},
        json={'user_transcript': 'First sentence.', 'grading_version': 'lexical-v2',
              'reference_sha256': attempt['reference_sha256']},
    )
    assert exam_only_resp.status_code == canonical_blocked.status_code == 404

    # class dictation wrong section -> blocked identically to grade route
    cdb, cauth, ctest, cassign = assigned_fixtures.world(monkeypatch, mode='required')
    fixtures._seed_section(cdb, ctest['id'], 2, 'Section two text.')
    class_attempt = fixtures._run(router.start_dictation_attempt(
        ctest['id'], 1, authorization=cauth, class_item='item',
    ))
    fixtures._run(router.grade_and_save_dictation_attempt_sentence(
        UUID(class_attempt['attempt_id']), 0,
        router.DictationAttemptAnswerRequest(user_transcript='Wrong.'), authorization=cauth,
    ))
    fixtures._run(router.submit_listening_dictation_session(
        router.DictationSessionRequest(
            attempt_id=class_attempt['attempt_id'], test_id=ctest['id'], section_num=1,
            client_request_id=uuid4(),
            sentences=[router.DictationSentenceSubmit(sentence_idx=0, user_transcript='Wrong.')],
        ),
        authorization=cauth,
    ))
    # Mutate class assignment sections to [2] so section 1 is now out of class drill scope.
    cassign['content_config']['skill_drill']['sections'] = [2]
    wrong_section = client.post(
        f"/api/listening/tests/dictation/attempts/{class_attempt['attempt_id']}/sentences/0/practice",
        headers={'Authorization': cauth},
        json={'user_transcript': 'A synthetic sentence.'},
    )
    assert wrong_section.status_code == 404


def _hold_first_save(monkeypatch, during):
    """Run `during()` after the first request was graded and just before it reaches the table."""
    real, held = dictation_module._save_dictation_answer, []

    def save(row):
        if not held:
            held.append(row)
            during()
        return real(row)

    monkeypatch.setattr(dictation_module, '_save_dictation_answer', save)


@pytest.mark.parametrize('saved_before', [False, True])
def test_a_save_that_reaches_the_table_late_does_not_replace_a_newer_answer(monkeypatch, saved_before):
    db, auth, test = world(monkeypatch)
    attempt = start(test, auth)
    if saved_before:
        answer(attempt, auth, text='Hi')
    _hold_first_save(monkeypatch, lambda: answer(attempt, auth, text='Hello there.'))
    with pytest.raises(HTTPException) as late:
        answer(attempt, auth, text='Hello')
    assert late.value.status_code == 409
    assert [row['user_transcript'] for row in db.tables['dictation_attempt_answers']] == ['Hello there.']
    resumed = start(test, auth)
    assert [item['user_transcript'] for item in resumed['answers']] == ['Hello there.']
    report = fixtures._run(router.submit_listening_dictation_session(submission(attempt), authorization=auth))
    assert report['accuracy'] == 1


def test_a_newer_request_wins_when_the_older_one_is_inserted_in_between(monkeypatch):
    db, auth, test = world(monkeypatch)
    attempt = start(test, auth)
    real_insert, older = fixtures._Q.insert, {}

    def insert(query, payload):
        if query.name == 'dictation_attempt_answers' and not older:
            older.update({**payload, 'user_transcript': 'Hello', 'updated_at': '2020-01-01T00:00:00+00:00'})
            db.tables[query.name].append(dict(older))
        return real_insert(query, payload)

    monkeypatch.setattr(fixtures._Q, 'insert', insert)
    answer(attempt, auth, text='Hello there.')
    assert [row['user_transcript'] for row in db.tables['dictation_attempt_answers']] == ['Hello there.']


def test_answers_sent_one_after_another_are_all_saved(monkeypatch):
    db, auth, test = world(monkeypatch)
    attempt = start(test, auth)
    for text in ('Hello', 'Hello there', 'Hello there.'):
        assert answer(attempt, auth, text=text)['user_transcript'] == text
        assert [row['user_transcript'] for row in db.tables['dictation_attempt_answers']] == [text]
