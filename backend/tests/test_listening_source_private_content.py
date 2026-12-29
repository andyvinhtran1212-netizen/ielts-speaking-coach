"""The 80-day readers take their content from the private content store."""
from __future__ import annotations

import pytest

from services import listening_source_audio as audio
from services import listening_source_editorial as editorial
from services import listening_source_figures as figures
from services import listening_source_native as native
from services import listening_source_question_audio as question_audio
from services import listening_source_supplements as supplements
from services import listening_source_text_overrides as text_overrides
from services import private_content as pc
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


@pytest.fixture(autouse=True)
def fresh_readers():
    for reader in READERS.values():
        reader.cache_clear()
    yield
    for reader in READERS.values():
        reader.cache_clear()


def test_every_listed_listening_file_has_a_reader():
    assert set(pc.store.list_paths("listening/")) == set(READERS)


@pytest.mark.parametrize("path", sorted(READERS))
def test_a_file_not_downloaded_yet_is_a_503_that_does_not_stick(tmp_path, monkeypatch, path):
    # An invented document: the reader refuses it, which shows it was read.
    store = sample_store(tmp_path, {path: {"schema": "invented", "schema_version": "invented",
                                           "days": [], "clips": []}}, on_disk=False)
    monkeypatch.setattr(pc, "store", store)
    with pytest.raises(pc.PrivateContentUnavailable):
        READERS[path]()
    store.sync_once()
    with pytest.raises(ValueError, match="Invalid"):
        READERS[path]()
