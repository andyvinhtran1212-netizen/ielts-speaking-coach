"""Invented 80-day Listening catalogues in the shape of the real ones.

Every word, number, drawing and hash is made up. What is kept is the structure
the readers depend on: 80 days, ten vocabulary days and one day without an
original recording, one day with a partial one, native blocks bound to their
source rows by digest, and the block ids whose behaviour the tests describe.
"""
from __future__ import annotations

import hashlib
from copy import deepcopy
from functools import lru_cache

import pytest

from services import listening_source_audio as audio
from services import listening_source_editorial as editorial
from services import listening_source_figures as figures
from services import listening_source_native as native
from services import listening_source_question_audio as question_audio
from services import listening_source_supplements as supplements
from services import listening_source_text_overrides as text_overrides
from services import private_content
from tests.private_content_samples import sample_store

READERS = {
    audio.CATALOG_PATH: audio.audio_catalog,
    editorial.CONTENT: editorial._revision,
    figures.CONTENT: figures.figure_catalog,
    native.CONTENT: native.revision,
    question_audio.CONTENT: question_audio.clip_catalog,
    supplements.CONTENT: supplements.catalog,
    text_overrides.CONTENT: text_overrides.revision,
}


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


PACKAGE_ID = 'invented-80-days'
SOURCE_MANIFEST = _sha('invented source manifest')
VOCABULARY_DAYS = range(61, 71)
NO_ORIGINAL = {*VOCABULARY_DAYS, 77}

DAY1 = '80-days:day-01:part-1:block-2'
DAY1_GRID = '80-days:day-01:part-2:block-1'
MAP = '80-days:day-35:part-2:block-1'
DAY37 = '80-days:day-37:part-1:block-1'
DAY48 = '80-days:day-48:resource:invented-story'
TABLE = '80-days:day-55:table_completion:block-1'
RESOURCE = '80-days:day-60:source-key'
STORIES = tuple(f'80-days:day-{day}:story-1' for day in (63, 64, 66, 68))
DAY80_SUMMARY = '80-days:day-80:part-1:block-summary'

TABLE_TITLE = 'Harbour open day'
TABLE_COLUMNS = ['Stand', 'Host', 'Tickets', 'Opens']
TABLE_ROWS = [
    ['Rope corner', 'Orlen', '(1) ____', '9:00'],
    ['Paper boats', 'Tamsin', '4', '9:30'],
    ['Net mending', '(2) ____', '2', '10:00'],
    ['Lamp room', 'Bero', '(3) ____', '10:15'],
    ['Map wall', 'Ilsa', '1', '(4) ____'],
    ['Knot race', 'Corvin', '6', '11:00'],
    ['Shell desk', '(5) ____', '3', '11:20'],
    ['Tide clock', 'Maren', '(6) ____', '11:45'],
    ['Soup tent', 'Doria', '5', '12:00'],
    ['Farewell horn', 'Pell', '0', '13:00'],
]
CJK_OPTION = ' (风筝)'
WORD_BANK = ['Copper', 'Willow', 'Marble', 'Velvet']
STUDY = {
    DAY48: {'resource_only': True, 'items': [], 'transcript': [],
            'description': 'Câu chuyện bịa: Bero muốn đi làm兼职 ở bến thuyền vào thứ Bảy.'},
    **{block_id: {'resource_only': True, 'items': [], 'transcript': [],
                  'description': 'Câu chuyện bịa để tự học, không tính điểm.'} for block_id in STORIES},
}


def _svg(name: str) -> str:
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><title>{name}</title>'
            '<rect x="4" y="4" width="112" height="72" fill="none" stroke="black"/>'
            '<text x="20" y="40">A</text></svg>')


def _figure(name: str) -> dict:
    return {'figure_id': f'{name}.svg', 'svg': _svg(name), 'width': 120, 'height': 80,
            'alt_vi': f'Hình vẽ lại từ đề gốc. Hình bịa {name}.'}


def _part(block_id: str) -> str:
    return block_id.rsplit(':', 1)[0]


def _question(block_id: str, q_num: int, kind: str = 'short_answer', options: dict | None = None,
              fields: list[dict] | None = None, word_limit: int | None = None) -> dict:
    day = ':'.join(block_id.split(':')[:2])
    return {'q_num': q_num, 'source_item_id': f'{day}:main:q-{q_num:02d}', 'source_display_number': str(q_num),
            'source_block_id': block_id, 'prompt': f'Invented prompt {q_num}.', 'response_type': kind,
            'selection_count': 1 if kind == 'single_choice' else None, 'word_limit': word_limit,
            'choice_label_only': False, 'options': options or {}, 'fields': fields or [],
            'review_status': 'CONFIRMED', 'evaluation_mode': 'self_review'}


def _source_block(block_id: str, questions: list[dict], source_en: str = 'Complete the notes.',
                  kind: str = 'short_answer', word_limit: int | None = None,
                  display_kind: str = 'practice', description: str = 'Invented block') -> dict:
    return {'block_id': block_id, 'part_id': _part(block_id), 'kind': kind,
            'instruction': {'source_en': source_en, 'student_vi': 'Nghe rồi làm theo hình cắt từ sách.',
                            'word_limit': word_limit, 'select_count': None},
            'item_ids': [q['source_item_id'] for q in questions],
            'source_question_numbers': [q['q_num'] for q in questions],
            'images': [{'asset_id': f'{block_id}:scan', 'storage_path': f'source-collections/{PACKAGE_ID}/scan.png',
                        'width': 1200, 'height': 700, 'alt_vi': 'Ảnh quét bịa'}],
            'shared_options': [], 'description': description, 'display_kind': display_kind,
            'study_available': display_kind != 'practice'}


@lru_cache(maxsize=1)
def _blocks() -> tuple[dict, dict, dict, list[dict]]:
    """Source rows, runtime questions and native rows, plus the supplement rows."""
    sources, practice, natives, extra = {}, {}, {}, []

    def add(block_id: str, questions=(), *, unscored=(), presentation=None, instruction_vi=None, **source):
        every = [*questions, *unscored]
        sources[block_id] = _source_block(block_id, every, **source)
        native_questions = [{'item_id': q['source_item_id'], 'source_display_number': q['source_display_number'],
                             'prompt': q['prompt'], 'fields': q['fields'],
                             'options': [{'id': key, 'label': label.replace(CJK_OPTION, '')}
                                         for key, label in q['options'].items()]} for q in every]
        row = {'source_block_sha256': native.block_digest(sources[block_id]),
               'presentation': {'title': '', 'kind': 'questions', 'text': '', 'columns': [], 'rows': [],
                                'word_bank': [], 'figures': [], 'questions': native_questions,
                                **(presentation or {})}}
        if questions:
            practice[block_id] = list(questions)
            row['practice_question_sha256'] = {q['source_item_id']: native.display_question_digest(q)
                                               for q in questions}
        if instruction_vi:
            row['instruction_vi'] = instruction_vi
        natives[block_id] = row
        for q in unscored:
            extra.append({'day': int(block_id.split(':')[1][4:]), 'item_id': q['source_item_id'],
                          'part_id': sources[block_id]['part_id'], 'block_id': block_id,
                          'response_type': q['response_type'], 'selection_count': q['selection_count'],
                          'word_limit': q['word_limit']})

    choices = {'A': 'A tin whistle', 'B': 'A paper lantern', 'C': 'A wool blanket', 'D': 'A clay jug'}
    add(DAY1, [_question(DAY1, n) for n in (6, 7, 8)], unscored=[_question(DAY1, 9, 'single_choice')],
        source_en='Listen and connect each number with its synonym (同义词).',
        presentation={'word_bank': WORD_BANK}, instruction_vi='Nghe và nối mỗi số với một từ trong danh sách.')
    add(DAY1_GRID, [_question(DAY1_GRID, n, 'single_choice', choices) for n in range(11, 16)],
        instruction_vi='Nghe và chọn một chữ cái.')
    add(MAP, [_question(MAP, n, 'single_choice', choices) for n in range(6, 11)],
        presentation={'figures': [_figure('invented-harbour-map')]}, kind='map_label')
    crowded = {**choices, 'D': f'The hall is full of kites{CJK_OPTION}.'}
    add(DAY37, [_question(DAY37, n, 'single_choice', crowded if n == 7 else choices) for n in range(1, 9)])
    add(TABLE, [_question(TABLE, n, word_limit=3) for n in range(1, 7)], word_limit=3,
        source_en='Complete the table. Write no more than three words.',
        presentation={'title': TABLE_TITLE, 'kind': 'table', 'columns': TABLE_COLUMNS, 'rows': TABLE_ROWS})
    add(RESOURCE, kind='source_study', display_kind='source_study',
        presentation={'kind': 'resource', 'text': 'Invented study notes about the lamp room.',
                      'figures': [_figure('invented-lamp-room')]})
    add(DAY48, kind='source_study', display_kind='source_study', source_en='',
        presentation={'kind': 'resource', 'text': 'Invented story about Bero and the boats.'})
    for block_id in STORIES:
        add(block_id, kind='source_study', display_kind='source_study', source_en='Story practice 听力故事',
            presentation={'kind': 'vocabulary', 'text': 'Invented story words.'})
    add(DAY80_SUMMARY, [_question(DAY80_SUMMARY, n, word_limit=2) for n in (3, 4, 5)], word_limit=2,
        instruction_vi='Điền tối đa hai từ vào phần tóm tắt.')

    for day in range(1, 81):
        prefix = f'80-days:day-{day:02d}'
        if day in VOCABULARY_DAYS:
            continue
        block_id = f'{prefix}:part-1:block-0'
        rows = [_question(block_id, n) for n in (31, 32)]
        if day == 2:
            rows[1] = _question(block_id, 32, 'multi_gap_completion', fields=[
                {'field_id': 'town', 'prompt': 'Town', 'word_limit': 2},
                {'field_id': 'day', 'prompt': 'Day', 'word_limit': 1}])
        if day == 77:
            add(block_id, unscored=rows)
        else:
            add(block_id, rows)
        if day == 76:
            missing = f'{prefix}:part-3:block-1'
            add(missing, unscored=[_question(missing, 21, 'single_choice', choices), _question(missing, 22)])
    for day in range(71, 81):
        total = sum(len(row['presentation']['questions']) for block_id, row in natives.items()
                    if block_id.startswith(f'80-days:day-{day}:'))
        natives[f'80-days:day-{day}:part-1:block-0']['presentation']['text'] = (
            f'Instructions\nNUMBER OF QUESTIONS: {total}\nYou will hear different recordings.')
    return sources, practice, natives, extra


def source_blocks() -> dict[str, dict]:
    """The imported package rows the native presentation is bound to."""
    return deepcopy(_blocks()[0])


def practice_questions() -> dict[str, list[dict]]:
    """The runtime questions of each practice block."""
    return deepcopy(_blocks()[1])


def _item_day(item_id: str) -> int:
    return int(item_id.split(':')[1][4:])


@lru_cache(maxsize=1)
def _files() -> dict[str, dict]:
    sources, practice, natives, extra = _blocks()
    storage = f'source-collections/{PACKAGE_ID}/{SOURCE_MANIFEST}'
    header = {'package_id': PACKAGE_ID, 'manifest_sha256': SOURCE_MANIFEST}
    questions = [q for row in natives.values() for q in row['presentation']['questions']]
    part_of = {q['item_id']: sources[block_id]['part_id'] for block_id, row in natives.items()
               for q in row['presentation']['questions']}

    days, clips = [], []
    for day in range(1, 81):
        own = sorted((q for q in questions if _item_day(q['item_id']) == day
                      and not (day == 76 and part_of[q['item_id']].endswith('part-3'))), key=lambda q: q['item_id'])
        original = None
        if day not in NO_ORIGINAL:
            end = 10.0 + 12 * len(own)
            source_sha, playback = _sha(f'original {day}'), _sha(f'practice {day}')
            original = {'sha256': source_sha, 'storage_path': f'{storage}/audio/{source_sha}.mp3',
                        'duration_seconds': end + 8, 'partial': day == 76,
                        'practice': {'sha256': playback, 'size_bytes': 1000 + day, 'duration_seconds': end - 4,
                                     'kept_intervals': [[4.0, end]], 'local_file': f'day-{day:02d}.mp3',
                                     'storage_path': f'{storage}/variants/original-practice-v1/{playback}.mp3'}}
            for index, q in enumerate(own):
                start, digest = 10.0 + 12 * index, _sha(f'clip {q["item_id"]}')
                clip = {'item_id': q['item_id'], 'part_id': part_of[q['item_id']],
                        'source_display_number': q['source_display_number'], 'source_sha256': source_sha,
                        'start': start, 'end': start + 10, 'sha256': digest, 'size_bytes': 500 + index,
                        'duration_seconds': 10.0, 'local_file': f'day-{day:02d}-{index}-1.mp3',
                        'context_kind': 'shared_context' if index % 2 else 'question',
                        'note_vi': 'Đoạn nghe bịa cho câu này.', 'day': day,
                        'storage_path': f'{storage}/clips/original-v1/{digest}.mp3'}
                if index % 2 == 0:
                    clip['kept_intervals'] = [[start, start + 10]]
                clips.append(clip)
        spoken = _sha(f'kokoro {day}')
        days.append({'day': day, 'source_day_id': f'80-days:day-{day:02d}', 'original': original, 'kokoro': {
            'sha256': spoken, 'storage_path': f'{storage}/variants/kokoro-v1/{spoken}.mp3',
            'duration_seconds': 60.0 + day, 'timing_note_vi': 'Bản đọc bịa.', 'caveats': [],
            'kind': ('source_vocabulary_pronunciation_extension' if day in VOCABULARY_DAYS
                     else 'reviewed_source_dialogue')}})

    drawn = {}
    for row in natives.values():
        for figure in row['presentation']['figures']:
            digest = _sha(f'png {figure["figure_id"]}')
            drawn[figure['figure_id']] = {
                'file': figure['figure_id'].replace('.svg', '.png'), 'source_svg_sha256': _sha(figure['svg']),
                'sha256': digest, 'width': 1200, 'height': 800, 'storage_path': f'{storage}/figures/gpt-v1/{digest}.png'}

    overrides = [
        {'block_id': DAY1, 'field': 'instruction.source_en', 'find': ' (同义词)', 'replace': '',
         'text': sources[DAY1]['instruction']['source_en']},
        {'block_id': DAY37, 'item_id': '80-days:day-37:main:q-07', 'field': 'options.D', 'find': CJK_OPTION,
         'replace': '', 'text': practice[DAY37][6]['options']['D']},
        {'block_id': DAY48, 'field': 'description', 'find': '兼职', 'replace': ' việc bán thời gian',
         'text': STUDY[DAY48]['description']},
        *({'block_id': block_id, 'field': 'instruction.source_en', 'find': ' 听力故事', 'replace': '',
           'text': sources[block_id]['instruction']['source_en']} for block_id in STORIES)]
    for row in overrides:
        row.update(source_sha256=_sha(row.pop('text')), note='Invented correction.')

    counts = []
    for day in range(1, 81):
        own = [q for q in questions if _item_day(q['item_id']) == day]
        counts.append({'day': day, 'source_position_count': len(own),
                       'response_field_count': sum(len(q['fields']) or 1 for q in own)})
    return {
        audio.CATALOG_PATH: {'schema': '80-days-audio-variants/1', **header, 'days': days},
        editorial.CONTENT: {
            'schema_version': '80-days-explanation-editorial/2', 'source_manifest_sha256': SOURCE_MANIFEST,
            'editorial_review': 'Invented review.',
            'items': {row['item_id']: {'source_explanation_sha256': _sha(f'explanation {row["item_id"]}'),
                                       'changes': {'next_action_vi': 'Bước tiếp theo bịa.'}} for row in extra}},
        figures.CONTENT: {'schema': '80-days-generated-figures/1', **header, 'figures': drawn},
        native.CONTENT: {'schema_version': '80-days-native/1', 'source_manifest_sha256': SOURCE_MANIFEST,
                         'days': list(range(1, 81)), 'blocks': natives},
        question_audio.CONTENT: {'schema': '80-days-original-clips/1', **header, 'clips': clips},
        supplements.CONTENT: {'schema': '80-days-supplements/1', 'source_manifest_sha256': SOURCE_MANIFEST,
                              'days': counts, 'questions': extra},
        text_overrides.CONTENT: {'schema_version': '80-days-text-overrides/1',
                                 'source_manifest_sha256': SOURCE_MANIFEST, 'overrides': overrides},
    }


def catalogue_files() -> dict[str, dict]:
    """The seven catalogue files, path -> JSON value."""
    return deepcopy(_files())


def clear_readers() -> None:
    for reader in READERS.values():
        reader.cache_clear()


@pytest.fixture(scope='module')
def _sample_listening_store(tmp_path_factory) -> private_content.PrivateContentStore:
    return sample_store(tmp_path_factory.mktemp('listening-80-days'), catalogue_files())


@pytest.fixture
def sample_listening(_sample_listening_store, monkeypatch):
    """Serve the invented catalogues instead of the real ones."""
    clear_readers()
    monkeypatch.setattr(private_content, 'store', _sample_listening_store)
    yield _sample_listening_store
    clear_readers()
