"""DICT-REOPEN-ACTIONS-1 (D-1016): GET …/dictation/session/{id}/practice-context.

Every transcript here is invented.
"""
from __future__ import annotations

import copy
import logging
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

import test_assigned_listening_dictation as assigned
import test_dictation_grading_routes as routes
from main import app
from routers import listening as router

fixtures = routes.fixtures
OTHER_SECTION = 'Undone section sentence.'


def context(session_id, auth='Bearer t'):
    return TestClient(app, raise_server_exceptions=False).get(
        f'/api/listening/tests/dictation/session/{session_id}/practice-context',
        headers={'Authorization': auth})


def practice(attempt_id, auth):
    return TestClient(app).post(
        f'/api/listening/tests/dictation/attempts/{attempt_id}/sentences/0/practice',
        headers={'Authorization': auth}, json={'user_transcript': 'Hello.'})


def submitted(monkeypatch, version='lexical-v2'):
    db, auth, test = routes.world(monkeypatch)
    fixtures._seed_section(db, test['id'], 2, OTHER_SECTION)
    attempt = routes.start(test, auth, version)
    routes.answer(attempt, auth, version=version)
    report = fixtures._run(router.submit_listening_dictation_session(routes.submission(attempt), authorization=auth))
    return db, auth, test, attempt, report['session_id']


def watch(monkeypatch, db):
    """Record every table read and every write or signed URL."""
    reads, writes, signed = [], [], []
    table, from_ = db.table, db.storage.from_

    def tracked(name):
        query = table(name)
        for verb in ('insert', 'upsert', 'update'):
            original = getattr(query, verb)
            setattr(query, verb, lambda *a, _v=verb, _o=original, **k: (writes.append((name, _v)), _o(*a, **k))[1])
        reads.append(name)
        return query

    monkeypatch.setattr(db, 'table', tracked)
    monkeypatch.setattr(db.storage, 'from_', lambda name: (signed.append(name), from_(name))[1])
    return reads, writes, signed


@pytest.mark.parametrize('version', ['legacy-whitespace-v1', 'lexical-v2'])
def test_owner_gets_the_attempt_of_this_report_and_nothing_is_written(monkeypatch, version):
    db, auth, test, attempt, session_id = submitted(monkeypatch, version)
    before = copy.deepcopy(db.tables)
    _reads, writes, _signed = watch(monkeypatch, db)
    response = context(session_id, auth)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body['session_id'] == session_id
    assert {key: body['attempt'][key] for key in ('attempt_id', 'test_id', 'section_num', 'grading_version',
                                                  'reference_sha256')} == {
        'attempt_id': attempt['attempt_id'], 'test_id': test['id'], 'section_num': 1,
        'grading_version': version, 'reference_sha256': attempt['reference_sha256']}
    assert [unit['text'] for unit in body['attempt']['units']] == ['— Hello there.']
    assert body['audio_url'].startswith('https://storage.test/')
    assert body['section_count'] == 2
    assert response.headers['cache-control'] == 'private, no-store'
    assert OTHER_SECTION not in response.text
    assert writes == [] and db.tables == before


def test_another_account_gets_404_before_any_paper_is_read(monkeypatch):
    db, auth, _test, _attempt, session_id = submitted(monkeypatch)

    async def other(_authorization):
        return {'id': 'other-user'}

    monkeypatch.setattr(router, '_require_auth', other)
    db.rpc_calls.clear()
    reads, writes, signed = watch(monkeypatch, db)
    response = context(session_id, auth)
    assert response.status_code == 404
    assert response.headers['cache-control'] == 'private, no-store'
    assert reads == ['dictation_sessions']
    assert writes == signed == db.rpc_calls == []


@pytest.mark.parametrize('change', [{'status': 'archived'}, {'is_public': False}])
def test_a_withdrawn_paper_still_practises_the_finished_attempt(monkeypatch, change):
    db, auth, _test, attempt, session_id = submitted(monkeypatch)
    db.tables['listening_tests'][0].update(change)
    allowed, response = practice(attempt['attempt_id'], auth), context(session_id, auth)
    assert response.status_code == allowed.status_code == 200
    assert response.json()['attempt']['attempt_id'] == attempt['attempt_id']
    # The opening route refuses this paper, so no other section is offered.
    assert response.json()['section_count'] == 0


@pytest.mark.parametrize('exam', [
    {'status': 'draft', 'active_section': 'not_started'},
    {'status': 'published', 'active_section': 'listening'},
])
@pytest.mark.parametrize('change', [{}, {'is_public': False}])
def test_a_paper_an_open_exam_still_uses_stays_closed(monkeypatch, change, exam):
    db, auth, test, _attempt, session_id = submitted(monkeypatch)
    db.tables['listening_tests'][0].update(change)
    db.tables['mock_exams'].append({'id': str(uuid4()), 'listening_test_id': test['id'], **exam})
    _reads, _writes, signed = watch(monkeypatch, db)
    assert context(session_id, auth).status_code == 404
    assert signed == []


def test_a_finished_exam_does_not_close_the_report(monkeypatch):
    db, auth, test, _attempt, session_id = submitted(monkeypatch)
    db.tables['listening_tests'][0].update(is_public=False)
    db.tables['mock_exams'].append({'id': str(uuid4()), 'listening_test_id': test['id'],
                                    'status': 'published', 'active_section': 'done'})
    assert context(session_id, auth).json()['attempt']


@pytest.mark.parametrize('change', [
    {'is_public': False, 'exam_only': True},
    {'metadata': {'source_family': 'blackeye'}},
])
def test_a_closed_paper_is_refused_exactly_like_practice(monkeypatch, change):
    db, auth, _test, attempt, session_id = submitted(monkeypatch)
    db.tables['listening_tests'][0].update(change)
    if 'metadata' in change:
        from services import listening_blackeye
        monkeypatch.setattr(listening_blackeye, 'is_blackeye', lambda _test: True)
    _reads, _writes, signed = watch(monkeypatch, db)
    refused, response = practice(attempt['attempt_id'], auth), context(session_id, auth)
    assert response.status_code == refused.status_code >= 400
    assert response.json()['detail'] == refused.json()['detail']
    assert signed == []


def test_cambridge_gate_also_applies(monkeypatch):
    from fastapi import HTTPException
    from services import cambridge_access_gate
    _db, auth, _test, _attempt, session_id = submitted(monkeypatch)

    def refuse(*_args):
        raise HTTPException(403, 'cohort')

    monkeypatch.setattr(cambridge_access_gate, 'require_active_cohort_for_cambridge', refuse)
    assert context(session_id, auth).status_code == 403


def no_attempt(db): db.tables['dictation_sessions'][0]['attempt_id'] = None
def unfinished(db): db.tables['dictation_attempts'][0]['status'] = 'in_progress'
def no_snapshot(db): db.tables['dictation_attempts'][0]['units_snapshot'] = None
def other_test(db): db.tables['dictation_attempts'][0]['test_id'] = str(uuid4())
def other_section(db): db.tables['dictation_attempts'][0]['section_num'] = 2
def other_owner(db): db.tables['dictation_attempts'][0]['user_id'] = 'other-user'


@pytest.mark.parametrize('change', [no_attempt, unfinished, no_snapshot, other_test, other_section, other_owner])
def test_without_a_matching_completed_attempt_no_audio_is_signed(monkeypatch, change):
    db, auth, _test, _attempt, session_id = submitted(monkeypatch)
    change(db)
    _reads, writes, signed = watch(monkeypatch, db)
    response = context(session_id, auth)
    assert response.status_code == 200, response.text
    assert response.json() == {'session_id': session_id, 'attempt': None, 'audio_url': None,
                               'audio_duration_seconds': None, 'section_count': 2}
    assert signed == writes == []


def test_section_count_is_what_the_section_list_will_show(monkeypatch):
    db, auth, test, _attempt, session_id = submitted(monkeypatch)
    # A section with nothing to dictate is not in the learner's list.
    db.tables['listening_content'][1]['transcript'] = ''
    boot = fixtures._run(router.get_listening_test_dictation(test['id'], authorization=auth))
    assert sum(1 for section in boot['sections'] if section['sentences']) == 1
    assert context(session_id, auth).json()['section_count'] == 1


def test_a_paper_without_audio_offers_neither_action(monkeypatch):
    db, auth, _test, _attempt, session_id = submitted(monkeypatch)
    db.tables['listening_tests'][0].update(assembled_audio_storage_path=None, full_audio_storage_path=None)
    body = context(session_id, auth).json()
    assert (body['audio_url'], body['audio_duration_seconds'], body['section_count']) == (None, None, 0)


def test_unexpected_failure_is_logged_without_content(monkeypatch, caplog):
    db, auth, _test, _attempt, session_id = submitted(monkeypatch)
    db.fail_tables.add('dictation_attempts')
    with caplog.at_level(logging.ERROR):
        response = context(session_id, auth)
    assert response.status_code == 500
    assert response.headers['cache-control'] == 'private, no-store'
    logged = [record.getMessage() for record in caplog.records if 'practice context' in record.getMessage()]
    assert len(logged) == 1 and session_id in logged[0] and 'forced lookup failure' not in logged[0]


def test_damaged_snapshot_is_a_logged_503(monkeypatch, caplog):
    db, auth, _test, _attempt, session_id = submitted(monkeypatch)
    db.tables['dictation_attempts'][0]['units_snapshot'] = [{'text': 'Changed later.'}]
    with caplog.at_level(logging.ERROR):
        assert context(session_id, auth).status_code == 503
    assert any('practice context' in record.getMessage() for record in caplog.records)


def class_report(monkeypatch):
    db, auth, test, assignment = assigned.world(monkeypatch, mode='required')
    body, report = assigned.complete_report(test, auth)
    return db, auth, assignment, str(body.attempt_id), report['session_id']


def test_open_homework_can_be_practised_and_has_no_section_count(monkeypatch):
    _db, auth, _assignment, attempt_id, session_id = class_report(monkeypatch)
    body = context(session_id, auth).json()
    assert body['attempt']['attempt_id'] == attempt_id and body['audio_url']
    assert body['section_count'] is None


# An archived class is refused by the paper policy in SQL, which this fake always
# grants; both routes call it through the same loader.
@pytest.mark.parametrize('state', ['past_due', 'closed', 'archived', 'left_class'])
@pytest.mark.parametrize('side', ['both', 'session', 'attempt'])
def test_closed_homework_is_refused_like_practice_whichever_side_names_it(monkeypatch, state, side):
    db, auth, assignment, attempt_id, session_id = class_report(monkeypatch)
    assigned.end_assignment_access(db, assignment, state)
    expected = practice(attempt_id, auth).status_code
    if side == 'session': db.tables['dictation_attempts'][0]['class_assignment_item_id'] = None
    if side == 'attempt': db.tables['dictation_sessions'][0]['class_assignment_item_id'] = None
    _reads, _writes, signed = watch(monkeypatch, db)
    response = context(session_id, auth)
    assert response.status_code == expected >= 400
    assert signed == []


@pytest.mark.parametrize('table', ['dictation_attempts', 'dictation_sessions'])
def test_homework_named_on_one_side_only_gives_no_attempt(monkeypatch, table):
    db, auth, _assignment, _attempt_id, session_id = class_report(monkeypatch)
    db.tables[table][0]['class_assignment_item_id'] = None
    _reads, _writes, signed = watch(monkeypatch, db)
    body = context(session_id, auth).json()
    assert body['attempt'] is None and body['audio_url'] is None and body['section_count'] is None
    assert signed == []
