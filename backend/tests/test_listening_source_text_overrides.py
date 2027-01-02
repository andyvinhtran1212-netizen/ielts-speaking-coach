"""Reviewed source text overrides replace only the audited stray CJK fragments."""
from copy import deepcopy
import asyncio
import hashlib
import json
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
import httpx
import pytest
from models.listening_source_collection import SOURCE_CONTRACT, SOURCE_PROGRAMME
from routers import listening_source_collection as router
from services import listening_source_collection as collection
from services import listening_source_native as native
from services import listening_source_text_overrides as overrides
from tests.listening_80_days_samples import _sample_listening_store, sample_listening  # noqa: F401
from tests import listening_80_days_samples as samples
from tests.listening_80_days_samples import DAY1, DAY37, DAY48, SOURCE_MANIFEST, STORIES

pytestmark = pytest.mark.usefixtures('sample_listening')
MANIFEST = SOURCE_MANIFEST
CJK = overrides.CJK
BLOCKS = samples.source_blocks()
PRACTICE = samples.practice_questions()
STUDY = samples.STUDY
HEADING = 'Story practice'
CORRECTED_OPTION = 'The hall is full of kites.'


def audited_sources():
    """Every learner-visible text of the samples that holds a CJK fragment."""
    yield DAY1, None, 'instruction.source_en', BLOCKS[DAY1]['instruction']['source_en']
    question = next(q for q in PRACTICE[DAY37] if q['source_item_id'] == '80-days:day-37:main:q-07')
    yield DAY37, question['source_item_id'], 'options.D', question['options']['D']
    yield DAY48, None, 'description', STUDY[DAY48]['description']
    for block_id in STORIES:
        yield block_id, None, 'instruction.source_en', BLOCKS[block_id]['instruction']['source_en']


@pytest.mark.parametrize('block_id, item_id, field, original', list(audited_sources()))
def test_each_audited_text_loses_only_its_cjk_fragment(block_id, item_id, field, original):
    row = overrides.revision()['index'][(block_id, item_id, field)]
    assert hashlib.sha256(original.encode()).hexdigest() == row['source_sha256']
    corrected = overrides.override_text(original, field=field, block_id=block_id, item_id=item_id, manifest_sha256=MANIFEST)
    assert CJK.search(original) and not CJK.search(corrected)
    assert corrected == original.replace(row['find'], row['replace'])


def test_reviewed_wording():
    texts = {block_id: overrides.override_text(original, field=field, block_id=block_id, item_id=item_id, manifest_sha256=MANIFEST)
             for block_id, item_id, field, original in audited_sources()}
    assert texts[DAY1] == 'Listen and connect each number with its synonym.'
    assert texts[DAY37] == CORRECTED_OPTION
    assert texts[DAY48] == 'Câu chuyện bịa: Bero muốn đi làm việc bán thời gian ở bến thuyền vào thứ Bảy.'
    assert all(texts[block_id] == HEADING for block_id in STORIES)


@pytest.mark.parametrize('mutation', [
    lambda kw: kw.update(manifest_sha256=None), lambda kw: kw.update(manifest_sha256=''),
    lambda kw: kw.update(manifest_sha256='a' * 64), lambda kw: kw.update(value=kw['value'] + ' '),
    lambda kw: kw.update(block_id='80-days:day-01:part-1:block-1'), lambda kw: kw.update(field='options.A'),
    lambda kw: kw.update(item_id='80-days:day-37:main:q-06'),
])
def test_other_manifests_sources_or_targets_are_returned_unchanged(mutation):
    for block_id, item_id, field, original in audited_sources():
        kwargs = {'value': original, 'field': field, 'block_id': block_id, 'item_id': item_id, 'manifest_sha256': MANIFEST}
        mutation(kwargs)
        assert overrides.override_text(**kwargs) == kwargs['value']


def lesson(day, block_id):
    return {'id': f'lesson-{day}', 'sequence_num': day, 'title': f'Day {day}', 'metadata': {'source_book': {
        'source_contract': SOURCE_CONTRACT, 'group': 'vocabulary', 'availability': {}, 'source_position_count': 0,
        'source_only_count': 0, 'parts': [], 'blocks': [deepcopy(BLOCKS[block_id])]},
        'source_study': {block_id: deepcopy(STUDY[block_id])}}}


@pytest.mark.parametrize('block_id', [DAY48, *STORIES])
@pytest.mark.parametrize('manifest', [MANIFEST, 'b' * 64])
def test_day_and_opened_study_serialize_the_correction_with_native_still_bound(monkeypatch, block_id, manifest):
    day = int(block_id.split(':')[1].removeprefix('day-'))
    package = {'package_id': 'source', 'manifest_sha256': manifest}
    async def auth(token):
        if token != 'Bearer learner': raise HTTPException(401, 'Sign in')
        return {'id': 'learner'}
    monkeypatch.setattr(router, 'get_supabase_user', auth)
    monkeypatch.setattr(router, '_context', lambda _: (package, [lesson(day, block_id)]))
    monkeypatch.setattr(collection, 'source_forms', lambda *_, **kwargs: [])
    from routers import listening
    monkeypatch.setattr(listening, '_programme_attempt_state', lambda *_: ({}, False))
    monkeypatch.setattr(router, '_sign', lambda _: pytest.fail('No archival raster signing'))
    app = FastAPI(); app.include_router(router.router)
    headers = {'Authorization': 'Bearer learner'}
    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://fixture') as client:
            path = f'/api/listening/source-collections/80-days/days/{day}'
            before = await client.get(path, headers=headers)
            assert before.status_code == 200 and not CJK.search(before.text)
            opened = await client.post(path + '/study', json={'block_ids': [block_id]}, headers=headers)
            assert opened.status_code == 200
            delivered = opened.json()['blocks'][0]
            bound = manifest == MANIFEST
            assert bool(delivered['native']) is bound
            source_en = BLOCKS[block_id]['instruction']['source_en']
            description = STUDY[block_id]['description']
            if block_id == DAY48:
                assert delivered['description'] == (description.replace('làm兼职', 'làm việc bán thời gian') if bound else description)
                assert delivered['instruction']['source_en'] == source_en
            else:
                assert delivered['instruction']['source_en'] == (HEADING if bound else source_en)
                assert delivered['description'] == description
            assert (CJK.search(opened.text) is None) is bound
    asyncio.run(check())


@pytest.mark.parametrize('block_id', [DAY1, DAY37])
@pytest.mark.parametrize('manifest', [MANIFEST, 'c' * 64])
def test_player_corrects_text_after_binding_native_to_the_original_questions(monkeypatch, block_id, manifest):
    from routers import listening
    questions = deepcopy(PRACTICE[block_id])
    original_questions = deepcopy(questions)
    payload = {'variant': 'programme_form_v1', 'source_contract': SOURCE_CONTRACT,
               'source_day': int(block_id.split(':')[1].removeprefix('day-')),
               'source_blocks': [deepcopy(BLOCKS[block_id])], 'questions': questions}
    monkeypatch.setattr(listening, '_student_audio_url_for_test', lambda _: ('/authorized.mp3', None, 90))
    monkeypatch.setattr(listening, '_sign_programme_visual_url', lambda _: pytest.fail('No PDF crop signing'))
    class Query:
        def __init__(self, table): self.table = table
        def select(self, *_): return self
        def eq(self, *_): return self
        def in_(self, *_): return self
        def order(self, *_): return self
        def limit(self, *_): return self
        def execute(self):
            if self.table == 'listening_content_packages':
                return SimpleNamespace(data=[{'manifest_sha256': manifest}])
            return SimpleNamespace(data=[{'id': 'section', 'section_num': 1, 'title': 'Part'}] if self.table == 'listening_content'
                                   else [{'content_id': 'section', 'order_num': 1, 'payload': payload}])
    monkeypatch.setattr(listening, 'supabase_admin', SimpleNamespace(table=Query))
    result = listening._assemble_listening_player_payload({'id': 'form', 'programme_id': SOURCE_PROGRAMME,
                                                           'content_package_id': 'canonical-package'})
    body = json.loads(json.dumps(result))
    bound = manifest == MANIFEST
    # Native binding is computed on the original rows, so the correction cannot unbind it.
    assert bool(body['source_blocks'][0]['native']) is bound
    delivered = body['sections'][0]['exercises'][0]['payload']['questions']
    source_en = BLOCKS[block_id]['instruction']['source_en']
    if block_id == DAY1:
        assert delivered == original_questions
        assert body['source_blocks'][0]['instruction']['source_en'] == (source_en.replace(' (同义词)', '') if bound else source_en)
    else:
        assert body['source_blocks'][0]['instruction']['source_en'] == source_en
        expected = deepcopy(original_questions)
        if bound:
            expected[6]['options']['D'] = CORRECTED_OPTION
        assert [q['options'] for q in delivered] == [q['options'] for q in expected]
    assert (CJK.search(json.dumps(body, ensure_ascii=False)) is None) is bound
    assert payload['questions'] == original_questions
