"""Completeness without renumbering or disclosing protected feedback."""
import json
from copy import deepcopy
import pytest
from fastapi import HTTPException
from services.listening_source_supplements import catalog, supplemental_questions
from services.listening_source_native import revision
from tests.listening_80_days_samples import _sample_listening_store, sample_listening  # noqa: F401
from tests.listening_80_days_samples import WORD_BANK

pytestmark = pytest.mark.usefixtures('sample_listening')


def display_fixture(day):
    rows = [row for row in catalog()['questions'] if row['day'] == day]
    blocks = [{'block_id': bid, 'native': value['presentation']} for bid, value in revision()['blocks'].items() if bid.startswith(f'80-days:day-{day:02d}:')]
    positions = [{**row, 'reason_vi': 'Thiếu audio hoặc chưa có đáp án tin cậy.', 'answer': 'PROTECTED', 'explanation': {'answer':'SECRET'}} for row in rows]
    return blocks, positions


def test_every_day_count_and_every_excluded_question_has_native_controls():
    data = catalog()
    total = 0
    for day in range(1,81):
        blocks, positions = display_fixture(day)
        questions, count = supplemental_questions(data['source_manifest_sha256'], day, blocks, positions)
        assert count == data['days'][day-1]['response_field_count']
        assert all(question['prompt'] for question in questions)
        assert all(question['options'] for question in questions if question['response_type'] in {'single_choice', 'multiple_choice', 'map_label'})
        wire = json.dumps(questions)
        assert all(secret not in wire for secret in ['PROTECTED','SECRET','"explanation"','"answer"','"q_num"'])
        total += len(questions)
    assert total == len(data['questions']) > 0


def test_day_one_q9_uses_bound_shared_choices_without_mutating_native_content():
    blocks, positions = display_fixture(1)
    before = deepcopy(blocks)
    questions, _ = supplemental_questions(catalog()['source_manifest_sha256'], 1, blocks, positions)
    assert questions[0]['item_id'] == '80-days:day-01:main:q-09'
    assert questions[0]['options'] == [{'id': word, 'label': word} for word in WORD_BANK]
    assert blocks == before


def test_missing_or_changed_native_or_position_binding_fails_closed():
    blocks, positions = display_fixture(1)
    with pytest.raises(HTTPException): supplemental_questions(catalog()['source_manifest_sha256'],1,[],positions)
    changed=deepcopy(positions);changed[0]['block_id']='another-block'
    with pytest.raises(HTTPException): supplemental_questions(catalog()['source_manifest_sha256'],1,blocks,changed)
    assert supplemental_questions('another-revision',1,blocks,positions) == ([],None)
